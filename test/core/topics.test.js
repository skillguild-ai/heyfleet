// Tests for configurable Pub/Sub topic overrides (`messagesTopic` and
// `directoryTopic` in config.json; `--messages-topic` and `--directory-topic`
// on `heyfleet setup`) across core and plugins.
//
// Time (2027-01-01): no real time decides a result of the runtime tests. Each
// mailroom and tool server runs on a clock that only the test moves
// (fixtures/held-clock.js), held from before the first store, lease or
// server is made: the mailroom's rounds, its lease, the fake Google's empty
// pull (which ends at once when the mailroom aborts it, as a real request
// does), the tool's submit deadline and every answer of the MCP client. A "then
// it happens" is "within this much of the test's clock", and a "nothing
// happens" is checked at every millisecond of a span. Every mailroom and
// server stops on that clock and must end at once, and no call to Pub/Sub may
// come while it stops or after. The joinDirectory test against a local HTTP
// server fires the one timeout it needs itself; no other request runs on a
// real timer. The tests of setup, doctor, the CLI and rotate run the fake
// gcloud of helpers/setup-fakes.js as child processes on the real clock.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  MESSAGES_TOPIC,
  DIRECTORY_TOPIC,
  PubSubError,
  createPubSub,
  isPubSubName,
  topicsFromConfig,
  requireTopics,
} from '../../core/pubsub.js';
import { setup, doctor } from '../../core/setup.js';
import { rotate } from '../../core/rotate.js';
import { main as cliMain } from '../../core/cli.js';
import {
  assertNoCliOrder,
  assertNoCliOrders,
  assertProjectToken,
  assertSetupRetryAction,
  assertUserOnlyDeletion,
  assertWaitingMailWarning,
} from './helpers/cli-diagnostics.js';
import {
  readCard,
  getCard,
  storeCard,
  cardKeys,
  joinDirectory,
  publishCard,
  refreshCard,
  publishedCard,
  recordPublishedCard,
} from '../../core/directory.js';
import { startMailroom } from '../../core/mailroom.js';
import { startToolServer, main as coreServerMain } from '../../core/tool-server.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { idText } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import { issueTicket } from '../../core/chats.js';
import { main as claudeServerMain } from '../../plugins/claude-code/scripts/server.js';
import { main as codexServerMain } from '../../plugins/codex/scripts/server.js';
import { main as copilotServerMain } from '../../plugins/copilot/scripts/server.js';
import { startAntigravityToolServer, main as agyServerMain } from '../../plugins/antigravity/scripts/server.js';
import { startAntigravityMailroom } from '../../plugins/antigravity/sidecars/mailroom/main.js';
import { startOrcaMailroom, main as orcaMailroomMain } from '../../plugins/orca/bin/mailroom.js';
import {
  SKIP,
  OWNER,
  PROJECT,
  DAY,
  world,
  identityFromFile,
  snapshot,
  sink,
} from './helpers/setup-fakes.js';
import { scratch } from './helpers/procs.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { heldClock } from './fixtures/held-clock.js';
import { A, B, NOW, ACCOUNT_A, certs, setup as setupStore } from './helpers/messages.js';
import { befriendOn, cardOf } from './helpers/peers.js';

const CUSTOM_MSG = 'team-agent-messages';
const CUSTOM_DIR = 'team-agent-directory';
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('no token in these tests');
  },
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const check = (h, name) => h.checks.find((c) => c.name === name);
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const textOf = (res) => res.content.map((c) => c.text).join('');

// ------------------------------------------------------------ the test's clock

// Times on the test's clock. A server or sidecar that waits on the clock while
// it starts gets it moved by START_MS at most, so that it fails and does not hang.
const START_MS = 10_000;
// How long the cases watch, at every millisecond, that nothing more happens
// (more than every timing of FAST, the submit deadlines of these tests and the
// lease retry of the Antigravity transient drain); and that nothing calls
// Pub/Sub after a stop or close.
const AFTER_MS = 1000;
const AFTER_STOP_MS = 1000;

// Moves the clock by ms, one millisecond at a time, and runs check(ms moved)
// after each step.
async function watch(clock, ms, check) {
  for (let i = 1; i <= ms; i += 1) {
    await clock.advance(1);
    check(i);
  }
}

const endOf = (promise) => {
  const end = { done: false };
  Promise.resolve(promise).then(
    (value) => Object.assign(end, { done: true, value }),
    (error) => Object.assign(end, { done: true, error }),
  );
  return end;
};

const failed = (what, error) => assert.fail(`${what} failed: ${error?.code ?? error?.name ?? 'error'}: ${error?.message ?? error}`);

// The value of a promise that may wait on the test's clock, which moves by
// limitMs at most. No end in that time, or a rejection, fails as an assertion.
async function onTime(clock, promise, what, limitMs) {
  const end = endOf(promise);
  await clock.until(() => end.done, what, limitMs);
  if ('error' in end) failed(what, end.error);
  return end.value;
}

// The value of a promise that ends at once: what is due at this instant runs,
// and the clock does not move. A later end, or a rejection, fails as an assertion.
async function atOnce(clock, promise, what) {
  const end = endOf(promise);
  await clock.runDue();
  assert.equal(end.done, true, `${what}: not at once on the test's clock`);
  if ('error' in end) failed(what, end.error);
  return end.value;
}

// Counts the calls that reach Pub/Sub (the clients' recorded calls). Taken
// right before a stop or close is asked, so that a call made while stopping
// counts; the check it returns, run once the stop has ended, asserts that no
// call came during the stop nor at any millisecond of the AFTER_STOP_MS after.
function quietFrom(clock, clients) {
  const counts = () => clients.map((c) => c.calls.length);
  const before = counts();
  return async (what) => {
    assert.deepEqual(counts(), before, `no call to Pub/Sub during ${what}`);
    await watch(clock, AFTER_STOP_MS, (ms) => assert.deepEqual(counts(), before, `no call to Pub/Sub ${ms} ms after ${what}`));
  };
}

// How far a clean-up moves the clock for a stop or close that the case did
// not reach: enough for what may still be in flight (a send waits up to its
// submit deadline, 200 ms in the cases that have a short one, then one poll
// step; a pull ends at once when aborted), short so that a stop that hangs
// fails fast.
const CLEANUP_MS = 300;

// A stop or close, asked once: stop() asks it and gives the promise of its
// end. The case asks it and checks that it ends at once. A case that fails
// before that asks it in its clean-up. A stop the case already asked is not
// waited for again: if it did not end at once, that is already the case's
// failure, and the clock does not run on for loops that did not stop
// (2027-01-01).
function stopper(clock, s, what, stop) {
  let stopping = null;
  const ask = () => (stopping ??= Promise.resolve(stop()));
  s.onCleanup(async () => {
    if (stopping === null) await clock.finish(ask(), `${what} (clean-up)`, CLEANUP_MS);
  });
  return ask;
}

// An MCP client whose answers are bounded on the test's clock: an answer may
// wait for the mailroom or a submit deadline, which only the clock's steps move.
function onClock(clock, client, limitMs) {
  return {
    initialize: () => onTime(clock, client.initialize(), 'the answer to initialize', limitMs),
    call: (name, args) => onTime(clock, client.call(name, args), `the answer to ${name}`, limitMs),
    text: (name, args) => onTime(clock, client.text(name, args), `the answer to ${name}`, limitMs),
    end: () => client.end(),
  };
}

// The fake Google's empty pull (helpers/google.js emptyWait) on the test's
// clock: it waits ms (setTimeout is looked up at each call), or ends at once
// when the mailroom aborts the pull, with the error a real request gives then.
function emptyWait({ ms, signal }) {
  return new Promise((resolve, reject) => {
    const aborted = () => new PubSubError('ABORTED', 'fake pull: aborted');
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const heldGoogle = (options = {}) => fakeGoogle({ emptyWaitMs: 10, ...options, emptyWait });

function makeHome(s, name, harness, { person = 'owner', machine, account, robot = null, messagesTopic, directoryTopic } = {}) {
  const home = path.join(s.dir, name);
  const dir = path.join(home, '.heyfleet', harness);
  const identity = loadOrCreateIdentity(dir);
  const config = {
    v: 1,
    harness,
    person,
    machine,
    project: PROJECT,
    account,
    robot,
    fallback: 'main',
    ...(messagesTopic !== undefined ? { messagesTopic } : {}),
    ...(directoryTopic !== undefined ? { directoryTopic } : {}),
  };
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const id = idText(identity.id);
  return {
    home,
    dir,
    harness,
    identity,
    id,
    code: friendCode({ id: identity.id, ...cardKeys(identity) }),
    address: `${person}/${machine}/${harness}`,
    account,
  };
}

// ------------------------------------------------------------ validation

describe('topic validation and config resolution (core/pubsub.js)', () => {
  test('isPubSubName accepts valid Pub/Sub names and rejects invalid ones', () => {
    for (const ok of ['messages', 'directory', 'abc', 'team-msg_1.2+~%', `a${'b'.repeat(254)}`]) {
      assert.equal(isPubSubName(ok), true, `accepts ${ok}`);
    }
    for (const bad of ['', '   ', 'ab', `a${'b'.repeat(255)}`, '1abc', 'bad topic', 'a/b', 'goog', 'goog-msg', 'GOOG_dir', null, undefined, 42, {}]) {
      assert.equal(isPubSubName(bad), false, `rejects ${JSON.stringify(bad)}`);
    }
  });

  test('topicsFromConfig defaults omitted fields, accepts overrides, and rejects invalid or equal topics', () => {
    assert.deepEqual(topicsFromConfig({}), {
      messagesTopic: MESSAGES_TOPIC,
      directoryTopic: DIRECTORY_TOPIC,
      problems: [],
    });
    assert.deepEqual(topicsFromConfig({ messagesTopic: CUSTOM_MSG }), {
      messagesTopic: CUSTOM_MSG,
      directoryTopic: DIRECTORY_TOPIC,
      problems: [],
    });
    assert.deepEqual(topicsFromConfig({ directoryTopic: CUSTOM_DIR }), {
      messagesTopic: MESSAGES_TOPIC,
      directoryTopic: CUSTOM_DIR,
      problems: [],
    });
    assert.deepEqual(topicsFromConfig({ messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR }), {
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
      problems: [],
    });

    // Collisions (explicit equal, or one overriding into the other's default)
    for (const cfg of [
      { messagesTopic: 'shared-topic', directoryTopic: 'shared-topic' },
      { messagesTopic: 'directory' },
      { directoryTopic: 'messages' },
    ]) {
      const res = topicsFromConfig(cfg);
      assert.ok(res.problems.length > 0, `rejects collision ${JSON.stringify(cfg)}`);
      assert.throws(() => requireTopics(cfg), TypeError);
    }

    // Non-object config documents are rejected (never silently default)
    for (const badDoc of [null, [], 'str', 42]) {
      const res = topicsFromConfig(badDoc);
      assert.ok(res.problems.length > 0, `rejects non-object ${JSON.stringify(badDoc)}`);
      assert.equal(res.messagesTopic, undefined);
      assert.equal(res.directoryTopic, undefined);
      assert.throws(() => requireTopics(badDoc), TypeError);
    }

    // Malformed values
    for (const bad of ['', 'bad topic', 'a/b', 'goog-1', null, 123]) {
      const m = topicsFromConfig({ messagesTopic: bad });
      assert.ok(m.problems.length > 0, `rejects bad messagesTopic ${JSON.stringify(bad)}`);
      assert.equal(m.messagesTopic, undefined);
      assert.throws(() => requireTopics({ messagesTopic: bad }), TypeError);

      const d = topicsFromConfig({ directoryTopic: bad });
      assert.ok(d.problems.length > 0, `rejects bad directoryTopic ${JSON.stringify(bad)}`);
      assert.equal(d.directoryTopic, undefined);
      assert.throws(() => requireTopics({ directoryTopic: bad }), TypeError);
    }
  });
});

// ------------------------------------------------------------ setup & doctor

describe('setup and doctor with custom topics', { skip: SKIP }, () => {
  test('fresh setup with custom topics writes them to config.json, binds subscriptions, seeks, publishes card, and passes doctor', async (t) => {
    const w = world(t);
    const r = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.messagesTopic, CUSTOM_MSG);
    assert.equal(r.directoryTopic, CUSTOM_DIR);

    const dir = w.dir('codex');
    const me = identityFromFile(dir);
    assert.deepEqual(readJson(path.join(dir, 'config.json')), {
      v: 1,
      harness: 'codex',
      person: 'owner',
      machine: 'mac-mini',
      project: PROJECT,
      account: OWNER,
      robot: null,
      fallback: 'main',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });

    assert.equal(w.google.get(`inbox-${me.id}`).topic, `projects/${PROJECT}/topics/${CUSTOM_MSG}`);
    assert.equal(w.google.get(`dir-${me.id}`).topic, `projects/${PROJECT}/topics/${CUSTOM_DIR}`);
    assert.equal(w.google.ops(w.google.calls, 'seek').length, 1);
    assert.equal(w.google.published.length, 1);
    assert.equal(w.google.published[0].topic, CUSTOM_DIR);

    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    assert.equal(publishedCard(store).topic, CUSTOM_DIR);
    store.close();

    // Repeat setup without flags preserves custom topics and writes nothing
    const mark = w.google.mark();
    const again = await setup({ harness: 'codex', ...w.deps() });
    assert.equal(again.ok, true, JSON.stringify(again.problems));
    assert.equal(again.alreadySetUp, true);
    assert.deepEqual(again.changes, []);
    assert.equal(again.messagesTopic, CUSTOM_MSG);
    assert.equal(again.directoryTopic, CUSTOM_DIR);
    assert.deepEqual(w.google.since(mark).filter((c) => WRITES.includes(c.op)), []);

    // doctor passes and shows custom topics in config check
    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.ok(check(d.harnesses[0], 'config').text.includes(`${CUSTOM_MSG}/${CUSTOM_DIR}`));
    assert.equal(check(d.harnesses[0], 'inbox').ok, true);
    assert.equal(check(d.harnesses[0], 'directory').ok, true);
    assert.equal(check(d.harnesses[0], 'card').ok, true);
  });

  test('switching from default topics to custom topics requires replacing mismatched subscriptions, then seeks and republishes card, and switching back removes keys from config.json', async (t) => {
    const w = world(t);
    const first = await setup({ harness: 'codex', ...w.deps() });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    const dir = w.dir('codex');
    const me = identityFromFile(dir);

    // Without deleting old subscriptions, Phase 1 refuses before touching config.json,
    // names both subscriptions and the project, warns deleting inbox loses waiting mail,
    // preserves both custom topic names in plain retry advice, and orders no CLI command.
    const beforeRefuse = snapshot(w.home);
    const markRefuse = w.google.mark();
    const refused = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.changes, []);
    assertNoCliOrders(refused.problems, 'topics switch refusal');
    for (const subName of [`inbox-${me.id}`, `dir-${me.id}`]) {
      const forSub = refused.problems.filter((p) => p.includes(subName));
      assert.equal(forSub.length, 1, `expected one problem for ${subName}, got: ${JSON.stringify(refused.problems)}`);
      const [p] = forSub;
      const label = `topics switch refusal (${subName})`;
      assertNoCliOrder(p, label);
      assertProjectToken(p, PROJECT, label);
      assertUserOnlyDeletion(p, label);
      assertWaitingMailWarning(p, label);
      assertSetupRetryAction(
        p,
        {
          harness: 'codex',
          expectProject: false,
          topicFlags: [['--messages-topic', CUSTOM_MSG], ['--directory-topic', CUSTOM_DIR]],
        },
        label,
      );
    }
    assert.deepEqual(w.google.since(markRefuse).filter((c) => WRITES.includes(c.op)), []);
    assert.deepEqual(snapshot(w.home), beforeRefuse);

    // After deleting old subscriptions, setup migrates cleanly, seeks dir-<id>, and republishes card
    w.google.remove(`inbox-${me.id}`);
    w.google.remove(`dir-${me.id}`);
    const markMigrate = w.google.mark();
    const migrated = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    assert.equal(migrated.ok, true, JSON.stringify(migrated.problems));
    assert.deepEqual(migrated.changes, ['config', 'inbox', 'directory', 'card']);
    assert.equal(w.google.ops(w.google.since(markMigrate), 'seek').length, 1);
    assert.equal(w.google.published.at(-1).topic, CUSTOM_DIR);
    assert.equal(readJson(path.join(dir, 'config.json')).messagesTopic, CUSTOM_MSG);
    assert.equal(readJson(path.join(dir, 'config.json')).directoryTopic, CUSTOM_DIR);

    // Trying to switch back to defaults WITHOUT deleting custom subscriptions
    // must preserve messages and directory topic names in plain retry advice,
    // warn deleting inbox loses waiting mail, and order no CLI command.
    const refusedReset = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: MESSAGES_TOPIC,
      directoryTopic: DIRECTORY_TOPIC,
    });
    assert.equal(refusedReset.ok, false);
    assertNoCliOrders(refusedReset.problems, 'topics reset refusal');
    for (const subName of [`inbox-${me.id}`, `dir-${me.id}`]) {
      const forSub = refusedReset.problems.filter((p) => p.includes(subName));
      assert.equal(forSub.length, 1, `expected one problem for ${subName}, got: ${JSON.stringify(refusedReset.problems)}`);
      const [p] = forSub;
      const label = `topics reset refusal (${subName})`;
      assertNoCliOrder(p, label);
      assertProjectToken(p, PROJECT, label);
      assertUserOnlyDeletion(p, label);
      assertWaitingMailWarning(p, label);
      assertSetupRetryAction(
        p,
        {
          harness: 'codex',
          expectProject: false,
          topicFlags: [['--messages-topic', MESSAGES_TOPIC], ['--directory-topic', DIRECTORY_TOPIC]],
        },
        label,
      );
    }

    // Switching back to defaults omits topic keys from config.json and card-published
    w.google.remove(`inbox-${me.id}`);
    w.google.remove(`dir-${me.id}`);
    const markBack = w.google.mark();
    const back = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: MESSAGES_TOPIC,
      directoryTopic: DIRECTORY_TOPIC,
    });
    assert.equal(back.ok, true, JSON.stringify(back.problems));
    assert.deepEqual(back.changes, ['config', 'inbox', 'directory', 'card']);
    assert.equal(w.google.ops(w.google.since(markBack), 'seek').length, 1);
    assert.equal(w.google.published.at(-1).topic, DIRECTORY_TOPIC);
    const cfgBack = readJson(path.join(dir, 'config.json'));
    assert.equal('messagesTopic' in cfgBack, false);
    assert.equal('directoryTopic' in cfgBack, false);
    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    assert.equal('topic' in publishedCard(store), false);
    store.close();
  });

  test('invalid or colliding explicit topics fail in phase 1 with zero Pub/Sub clients and never fall back to saved config', async (t) => {
    for (const opts of [
      { messagesTopic: '' },
      { messagesTopic: 'bad topic' },
      { messagesTopic: 'goog-msg' },
      { messagesTopic: 'ab' },
      { messagesTopic: null },
      { directoryTopic: '' },
      { directoryTopic: 'a/b' },
      { directoryTopic: 'GOOG_dir' },
      { directoryTopic: 99 },
      { messagesTopic: 'same-topic', directoryTopic: 'same-topic' },
      { messagesTopic: 'directory' },
      { directoryTopic: 'messages' },
    ]) {
      const w = world(t);
      const r = await setup({ harness: 'codex', ...w.deps(), ...opts });
      assert.equal(r.ok, false, `refuses ${JSON.stringify(opts)}`);
      assert.deepEqual(r.changes, []);
      assert.equal(fs.existsSync(w.dir('codex')), false);
      assert.deepEqual(w.google.made, [], `no Pub/Sub client for ${JSON.stringify(opts)}`);
    }

    // Does not fall through to saved custom topics on rerun
    const w = world(t);
    assert.equal((await setup({ harness: 'codex', ...w.deps(), messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR })).ok, true);
    const before = snapshot(w.home);
    const madeBefore = w.google.made.length;
    for (const opts of [
      { messagesTopic: 'bad topic' },
      { directoryTopic: 'goog-bad' },
      { messagesTopic: CUSTOM_DIR },
      { directoryTopic: CUSTOM_MSG },
    ]) {
      const r = await setup({ harness: 'codex', ...w.deps(), ...opts });
      assert.equal(r.ok, false, `rerun refuses ${JSON.stringify(opts)}`);
      assert.equal(w.google.made.length, madeBefore);
      assert.deepEqual(snapshot(w.home), before);
    }
  });

  test('malformed or colliding saved config.json topics fail doctor and setup without making Pub/Sub clients, and explicit valid flags repair config', async (t) => {
    for (const patch of [
      { messagesTopic: 'bad topic' },
      { messagesTopic: null },
      { directoryTopic: 'goog-dir' },
      { directoryTopic: null },
      { messagesTopic: 'same-topic', directoryTopic: 'same-topic' },
    ]) {
      const w = world(t);
      assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);
      const file = path.join(w.dir('codex'), 'config.json');
      fs.writeFileSync(file, `${JSON.stringify({ ...readJson(file), ...patch }, null, 2)}\n`, { mode: 0o600 });

      const madeBefore = w.google.made.length;
      const d = await doctor({ harness: 'codex', ...w.deps() });
      assert.equal(d.ok, false, `doctor fails for ${JSON.stringify(patch)}`);
      assert.equal(check(d.harnesses[0], 'config').ok, false);
      if ('directoryTopic' in patch) assert.equal(check(d.harnesses[0], 'card').ok, false);
      assert.equal(w.google.made.length, madeBefore, `doctor makes no Pub/Sub client for ${JSON.stringify(patch)}`);

      const r = await setup({ harness: 'codex', ...w.deps() });
      assert.equal(r.ok, false, `setup refuses without override for ${JSON.stringify(patch)}`);
      assert.equal(w.google.made.length, madeBefore, `setup makes no Pub/Sub client for ${JSON.stringify(patch)}`);
    }

    // Explicit valid flags repair malformed saved topics
    const w = world(t);
    assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);
    const file = path.join(w.dir('codex'), 'config.json');
    fs.writeFileSync(file, `${JSON.stringify({ ...readJson(file), messagesTopic: 'bad topic', directoryTopic: null }, null, 2)}\n`, { mode: 0o600 });
    const repaired = await setup({
      harness: 'codex',
      ...w.deps(),
      messagesTopic: MESSAGES_TOPIC,
      directoryTopic: DIRECTORY_TOPIC,
    });
    assert.equal(repaired.ok, true, JSON.stringify(repaired.problems));
    const fixed = readJson(file);
    assert.equal('messagesTopic' in fixed, false);
    assert.equal('directoryTopic' in fixed, false);
  });

  test('doctor detects card mismatch when directoryTopic changes in config.json', async (t) => {
    const w = world(t);
    assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);
    const dir = w.dir('codex');
    const me = identityFromFile(dir);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, `${JSON.stringify({ ...readJson(file), directoryTopic: CUSTOM_DIR }, null, 2)}\n`, { mode: 0o600 });
    w.google.patch(`dir-${me.id}`, { topic: `projects/${PROJECT}/topics/${CUSTOM_DIR}` });

    const d = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(d.ok, false);
    assert.equal(check(d.harnesses[0], 'directory').ok, true);
    assert.equal(check(d.harnesses[0], 'card').ok, false);
    assert.ok(check(d.harnesses[0], 'card').text.includes(CUSTOM_DIR));
  });
});

// ------------------------------------------------------------ CLI

describe('CLI flags --messages-topic and --directory-topic', { skip: SKIP }, () => {
  async function cli(w, argv) {
    const stdout = sink();
    const stderr = sink();
    const code = await cliMain(argv, { stdout, stderr, ...w.deps() });
    return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines };
  }

  test('setup passes --messages-topic and --directory-topic and prints topics line only when overridden', async (t) => {
    const w = world(t);
    const custom = await cli(w, [
      'setup', '--harness', 'codex',
      '--messages-topic', CUSTOM_MSG,
      '--directory-topic', CUSTOM_DIR,
    ]);
    assert.equal(custom.code, 0, custom.err);
    assert.ok(custom.outLines.includes(`topics: messages=${CUSTOM_MSG}, directory=${CUSTOM_DIR}`), custom.out);
    const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
    assert.equal(cfg.messagesTopic, CUSTOM_MSG);
    assert.equal(cfg.directoryTopic, CUSTOM_DIR);

    const w2 = world(t);
    const def = await cli(w2, ['setup', '--harness', 'codex']);
    assert.equal(def.code, 0, def.err);
    assert.ok(!def.outLines.some((l) => l.startsWith('topics: ')), def.out);
  });

  test('duplicate or misplaced topic flags exit 2 with usage mentioning both flags', async (t) => {
    for (const argv of [
      ['setup', '--harness', 'codex', '--messages-topic', 'aaa', '--messages-topic', 'bbb'],
      ['setup', '--harness', 'codex', '--directory-topic', 'aaa', '--directory-topic', 'bbb'],
      ['doctor', '--messages-topic', 'aaa'],
      ['rotate', '--harness', 'codex', '--directory-topic', 'aaa'],
    ]) {
      const w = world(t);
      const res = await cli(w, argv);
      assert.equal(res.code, 2, `${JSON.stringify(argv)}: ${res.err}`);
      assert.ok(res.err.includes('--messages-topic'), res.err);
      assert.ok(res.err.includes('--directory-topic'), res.err);
    }
  });
});

// ------------------------------------------------------------ directory & rotate

describe('directory card record and rotate with custom topics', { skip: SKIP }, () => {
  test('refreshCard republishes when directory topic changes and stays fresh on repeat', async (t) => {
    const { store, lease } = setupStore(t, { prefix: 'topics-card-' });
    const calls = [];
    const pubsub = {
      async publish(topic, messages) {
        calls.push({ topic, messages });
        return ['m1'];
      },
    };
    const base = { lease, pubsub, identity: A, address: 'owner/mac-a/codex', account: ACCOUNT_A, project: PROJECT, now: NOW };
    assert.equal((await refreshCard(base)).outcome, 'published');
    assert.equal(calls.at(-1).topic, DIRECTORY_TOPIC);
    assert.equal('topic' in publishedCard(store), false);

    // Switching to a custom topic forces immediate publish even within refresh interval
    assert.equal((await refreshCard({ ...base, topic: CUSTOM_DIR, now: NOW + 1000 })).outcome, 'published');
    assert.equal(calls.at(-1).topic, CUSTOM_DIR);
    assert.equal(publishedCard(store).topic, CUSTOM_DIR);

    // Repeat on the same custom topic is fresh
    assert.equal((await refreshCard({ ...base, topic: CUSTOM_DIR, now: NOW + 2000 })).outcome, 'fresh');
    assert.equal(calls.length, 2);

    // recordPublishedCard omits topic when given default DIRECTORY_TOPIC
    recordPublishedCard(store, { project: PROJECT, address: 'owner/mac-a/codex', account: ACCOUNT_A, code: 'X', topic: DIRECTORY_TOPIC });
    assert.equal('topic' in publishedCard(store), false);
  });

  test('joinDirectory persists pending seek across a failed seek even with an old peer card present, on switch and switch-back', async (t) => {
    const { store } = setupStore(t, { prefix: 'topics-join-', acquire: false });
    const peerCard = readCard(cardOf(B));
    storeCard(store, peerCard);

    const makeSub = (topic) => ({
      name: `projects/${PROJECT}/subscriptions/dir-x`,
      topic: `projects/${PROJECT}/topics/${topic}`,
      pushConfig: {},
      ackDeadlineSeconds: 60,
      messageRetentionDuration: '604800s',
      expirationPolicy: {},
    });

    // Initial setup on default directory (sought once -> directory-sought:dir-x recorded)
    let seeks = 0;
    const okFake = (exists) => ({
      async getSubscription() { return exists; },
      async createSubscription() { return {}; },
      async seek() { seeks += 1; },
    });
    assert.deepEqual(
      await joinDirectory({ pubsub: okFake(null), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: PROJECT, now: NOW }),
      { created: true, sought: true },
    );
    assert.equal(seeks, 1);

    // Switch to CUSTOM_DIR with old peer B still in cards: create succeeds, seek fails -> retry must still seek, third run must not
    let failNextSeek = true;
    let existing = null;
    const flaky = (topic) => ({
      async getSubscription() { return existing; },
      async createSubscription() { existing = makeSub(topic); return existing; },
      async seek() {
        seeks += 1;
        if (failNextSeek) {
          failNextSeek = false;
          throw new PubSubError('UNAVAILABLE', 'seek failed', 503);
        }
      },
    });
    await assert.rejects(
      joinDirectory({ pubsub: flaky(CUSTOM_DIR), store, subscription: 'dir-x', self: A.id, topic: CUSTOM_DIR, project: PROJECT, now: NOW + 1000 }),
      (e) => e.code === 'UNAVAILABLE',
    );
    assert.equal(seeks, 2);
    assert.deepEqual(
      await joinDirectory({ pubsub: flaky(CUSTOM_DIR), store, subscription: 'dir-x', self: A.id, topic: CUSTOM_DIR, project: PROJECT, now: NOW + 2000 }),
      { created: false, sought: true },
    );
    assert.equal(seeks, 3);
    assert.deepEqual(
      await joinDirectory({ pubsub: flaky(CUSTOM_DIR), store, subscription: 'dir-x', self: A.id, topic: CUSTOM_DIR, project: PROJECT, now: NOW + 3000 }),
      { created: false, sought: false },
    );
    assert.equal(seeks, 3);

    // Switch back to default DIRECTORY_TOPIC (old directory-sought:dir-x still in store): failed seek -> retry still seeks -> third run does not
    existing = null;
    failNextSeek = true;
    await assert.rejects(
      joinDirectory({ pubsub: flaky(DIRECTORY_TOPIC), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: PROJECT, now: NOW + 4000 }),
      (e) => e.code === 'UNAVAILABLE',
    );
    assert.equal(seeks, 4);
    assert.deepEqual(
      await joinDirectory({ pubsub: flaky(DIRECTORY_TOPIC), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: PROJECT, now: NOW + 5000 }),
      { created: false, sought: true },
    );
    assert.equal(seeks, 5);
    assert.deepEqual(
      await joinDirectory({ pubsub: flaky(DIRECTORY_TOPIC), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: PROJECT, now: NOW + 6000 }),
      { created: false, sought: false },
    );
    assert.equal(seeks, 5);
  });

  test('joinDirectory seeks after cut-off create response (retried to 409) and after timed-out create, even with an old peer card present', { timeout: 15_000 }, async (t) => {
    // No request runs on a real timer (2027-01-01): each request asks the
    // client's timeoutSignal for a signal of its own, with its op and the
    // client's timeoutMs, and here none of them fires by itself. Only case B
    // fires one: the create's. Each case checks that every request the server
    // got asked for its own signal, in the same order, with the op of that
    // request and the full timeoutMs.
    const TIMEOUT_MS = 12_345;
    const OPS = { GET: 'getSubscription', PUT: 'createSubscription', POST: 'seek' };
    const heldTimeouts = () => {
      const given = [];
      const timeoutSignal = (ms, op) => {
        const controller = new AbortController();
        given.push({ op, ms, controller });
        return controller.signal;
      };
      return { given, timeoutSignal, asked: () => given.map(({ op, ms }) => ({ op, ms })) };
    };
    const ownSignals = (log, timeouts, what) =>
      assert.deepEqual(timeouts.asked(), log.map((line) => ({ op: OPS[line.split(' ')[0]], ms: TIMEOUT_MS })), what);
    // A rejection becomes a value, so that a run that should work and fails
    // fails the test as an assertion that shows the error.
    const outcomeOf = (promise) =>
      promise.then(
        (value) => ({ value }),
        (error) => ({ error: { code: error?.code, status: error?.status, message: error?.message } }),
      );

    // The server's log holds one line per request: method and subscription.
    const startServer = async (handler) => {
      const sockets = new Set();
      const log = [];
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          log.push(`${req.method} ${req.url.replace(/^.*\/subscriptions\//, '')}`);
          handler(req, res, Buffer.concat(chunks).toString('utf8'));
        });
      });
      server.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(async () => {
        for (const sock of sockets) sock.destroy();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve()));
      });
      return { endpoint: `http://127.0.0.1:${server.address().port}`, log };
    };

    const sendJson = (res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const subShape = (topic) => ({
      name: `projects/${PROJECT}/subscriptions/dir-x`,
      topic: `projects/${PROJECT}/topics/${topic}`,
      pushConfig: {},
      ackDeadlineSeconds: 60,
      messageRetentionDuration: '604800s',
      expirationPolicy: {},
    });
    const fakeTokens = { async accessToken() { return 'fake-token'; } };

    // Case A: PUT 1 creates subscription then cuts off response body -> client retries -> PUT 2 gets 409 ALREADY_EXISTS
    {
      const { store } = setupStore(t, { prefix: 'topics-cutoff-', acquire: false });
      storeCard(store, readCard(cardOf(B)));
      let exists = false;
      let puts = 0;
      let seeks = 0;
      const { endpoint, log } = await startServer((req, res) => {
        if (req.method === 'GET' && req.url.endsWith('/subscriptions/dir-x')) {
          if (!exists) return sendJson(res, 404, { error: { code: 404 } });
          return sendJson(res, 200, subShape(CUSTOM_DIR));
        }
        if (req.method === 'PUT' && req.url.endsWith('/subscriptions/dir-x')) {
          puts += 1;
          if (puts === 1) {
            exists = true;
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
            res.write('{"partial":');
            res.socket.destroy();
            return;
          }
          return sendJson(res, 409, { error: { code: 409 } });
        }
        if (req.method === 'POST' && req.url.endsWith('/subscriptions/dir-x:seek')) {
          seeks += 1;
          return sendJson(res, 200, {});
        }
        return sendJson(res, 500, { error: { code: 500 } });
      });
      const timeouts = heldTimeouts();
      const ps = createPubSub({
        project: PROJECT,
        account: OWNER,
        tokens: fakeTokens,
        endpoint,
        timeoutMs: TIMEOUT_MS,
        timeoutSignal: timeouts.timeoutSignal,
        attempts: 3,
        sleep: async () => {},
      });
      const out1 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW,
        sleep: async () => {},
      }));
      assert.equal(puts, 2, 'client retried PUT after cut-off body and hit 409');
      assert.deepEqual(out1, { value: { created: false, sought: true } });
      assert.equal(seeks, 1, 'sought once on recovery from cut-off create');

      const out2 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      }));
      assert.deepEqual(out2, { value: { created: false, sought: false } });
      assert.equal(seeks, 1, 'no second seek on repeat run');
      ownSignals(log, timeouts, 'case A: each request had a timeout signal of its own');
    }

    // Case B: PUT creates subscription then times out -> next run sees existing subscription and still seeks.
    // The test decides when the create times out: it fires the create's timeout signal once the
    // fake server has the PUT. No other signal fires. The server then ends the PUT's connection,
    // so a client that ignored the timeout signal fails with another code instead of hanging.
    {
      const { store } = setupStore(t, { prefix: 'topics-timeout-', acquire: false });
      storeCard(store, readCard(cardOf(B)));
      let exists = false;
      let seeks = 0;
      const timeouts = heldTimeouts();
      const { endpoint, log } = await startServer((req, res) => {
        if (req.method === 'GET' && req.url.endsWith('/subscriptions/dir-x')) {
          if (!exists) return sendJson(res, 404, { error: { code: 404 } });
          return sendJson(res, 200, subShape(CUSTOM_DIR));
        }
        if (req.method === 'PUT' && req.url.endsWith('/subscriptions/dir-x')) {
          exists = true;
          // The signal of the request in flight, when it is the create's.
          const current = timeouts.given.at(-1);
          if (current?.op === 'createSubscription') current.controller.abort(new DOMException('create timed out', 'TimeoutError'));
          res.socket.destroy();
          return;
        }
        if (req.method === 'POST' && req.url.endsWith('/subscriptions/dir-x:seek')) {
          seeks += 1;
          return sendJson(res, 200, {});
        }
        return sendJson(res, 500, { error: { code: 500 } });
      });
      const ps = createPubSub({
        project: PROJECT,
        account: OWNER,
        tokens: fakeTokens,
        endpoint,
        timeoutMs: TIMEOUT_MS,
        timeoutSignal: timeouts.timeoutSignal,
        attempts: 1,
        sleep: async () => {},
      });
      await assert.rejects(
        joinDirectory({
          pubsub: ps,
          store,
          subscription: 'dir-x',
          self: A.id,
          topic: CUSTOM_DIR,
          project: PROJECT,
          now: NOW,
          sleep: async () => {},
        }),
        (e) => {
          assert.equal(e.code, 'TIMEOUT', `create fails as timed out: ${e.message}`);
          return true;
        },
      );
      assert.equal(seeks, 0, 'timed out before seek');

      const mark = log.length;
      const askedMark = timeouts.given.length;
      const out2 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      }));
      assert.deepEqual(out2, { value: { created: false, sought: true } });
      assert.equal(seeks, 1, 'sought once on recovery after timed-out create');
      // The recovery get and seek reached the server, each on a signal of its
      // own with the full timeoutMs: neither inherits the create's spent timeout.
      assert.deepEqual(log.slice(mark), ['GET dir-x', 'POST dir-x:seek'], 'the recovery get and seek reached the server');
      assert.deepEqual(
        timeouts.asked().slice(askedMark),
        [{ op: 'getSubscription', ms: TIMEOUT_MS }, { op: 'seek', ms: TIMEOUT_MS }],
        'the recovery get and seek each asked for a full timeout of their own',
      );

      const out3 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 2000,
        sleep: async () => {},
      }));
      assert.deepEqual(out3, { value: { created: false, sought: false } });
      assert.equal(seeks, 1, 'no second seek on third run');
      ownSignals(log, timeouts, 'case B: each request had a timeout signal of its own');
      assert.deepEqual(
        timeouts.given.filter((g) => g.controller.signal.aborted).map((g) => g.op),
        ['createSubscription'],
        'only the create timed out',
      );
    }

    // Case C: PUT creates subscription then returns HTTP 499 (cancelled) -> next run still seeks once across two reruns
    {
      const { store } = setupStore(t, { prefix: 'topics-499-', acquire: false });
      storeCard(store, readCard(cardOf(B)));
      let exists = false;
      let seeks = 0;
      const { endpoint, log } = await startServer((req, res) => {
        if (req.method === 'GET' && req.url.endsWith('/subscriptions/dir-x')) {
          if (!exists) return sendJson(res, 404, { error: { code: 404 } });
          return sendJson(res, 200, subShape(CUSTOM_DIR));
        }
        if (req.method === 'PUT' && req.url.endsWith('/subscriptions/dir-x')) {
          exists = true;
          return sendJson(res, 499, { error: { code: 499, status: 'CANCELLED' } });
        }
        if (req.method === 'POST' && req.url.endsWith('/subscriptions/dir-x:seek')) {
          seeks += 1;
          return sendJson(res, 200, {});
        }
        return sendJson(res, 500, { error: { code: 500 } });
      });
      const timeouts = heldTimeouts();
      const ps = createPubSub({
        project: PROJECT,
        account: OWNER,
        tokens: fakeTokens,
        endpoint,
        timeoutMs: TIMEOUT_MS,
        timeoutSignal: timeouts.timeoutSignal,
        attempts: 3,
        sleep: async () => {},
      });
      await assert.rejects(
        joinDirectory({
          pubsub: ps,
          store,
          subscription: 'dir-x',
          self: A.id,
          topic: CUSTOM_DIR,
          project: PROJECT,
          now: NOW,
          sleep: async () => {},
        }),
        (e) => e.code === 'BAD_REQUEST' && e.status === 499,
      );
      assert.equal(seeks, 0, '499 occurred before seek');

      const out2 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      }));
      assert.deepEqual(out2, { value: { created: false, sought: true } });
      assert.equal(seeks, 1, 'sought once on recovery after HTTP 499 create');

      const out3 = await outcomeOf(joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 2000,
        sleep: async () => {},
      }));
      assert.deepEqual(out3, { value: { created: false, sought: false } });
      assert.equal(seeks, 1, 'no second seek on second rerun');
      ownSignals(log, timeouts, 'case C: each request had a timeout signal of its own');
    }
  });

  test('joinDirectory scopes pending seek per project so project B cannot clear project A recovery', async (t) => {
    const { store } = setupStore(t, { prefix: 'topics-xproj-', acquire: false });
    storeCard(store, readCard(cardOf(B)));

    const subFor = (project, topic) => ({
      name: `projects/${project}/subscriptions/dir-x`,
      topic: `projects/${project}/topics/${topic}`,
      pushConfig: {},
      ackDeadlineSeconds: 60,
      messageRetentionDuration: '604800s',
      expirationPolicy: {},
    });

    const state = {
      'proj-a': { exists: false, seeks: 0, failSeek: true },
      'proj-b': { exists: false, seeks: 0, failSeek: false },
    };
    const clientFor = (project) => ({
      async getSubscription() {
        return state[project].exists ? subFor(project, DIRECTORY_TOPIC) : null;
      },
      async createSubscription() {
        state[project].exists = true;
        return subFor(project, DIRECTORY_TOPIC);
      },
      async seek() {
        if (state[project].failSeek) {
          state[project].failSeek = false;
          throw new PubSubError('UNAVAILABLE', 'seek failed', 503);
        }
        state[project].seeks += 1;
      },
    });

    // 1) Caught up in project B
    assert.deepEqual(
      await joinDirectory({ pubsub: clientFor('proj-b'), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: 'proj-b', now: NOW }),
      { created: true, sought: true },
    );
    assert.equal(state['proj-b'].seeks, 1);

    // 2) Switch to project A (same topic): create succeeds, seek fails
    await assert.rejects(
      joinDirectory({ pubsub: clientFor('proj-a'), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: 'proj-a', now: NOW + 1000 }),
      (e) => e.code === 'UNAVAILABLE',
    );
    assert.equal(state['proj-a'].seeks, 0);

    // 3) Run setup in project B again: must NOT seek B and must NOT clear A's pending seek
    assert.deepEqual(
      await joinDirectory({ pubsub: clientFor('proj-b'), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: 'proj-b', now: NOW + 2000 }),
      { created: false, sought: false },
    );
    assert.equal(state['proj-b'].seeks, 1, 'no extra seek in project B');

    // 4) Return to project A: recovers with exactly one seek, and a repeat does not seek again
    assert.deepEqual(
      await joinDirectory({ pubsub: clientFor('proj-a'), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: 'proj-a', now: NOW + 3000 }),
      { created: false, sought: true },
    );
    assert.equal(state['proj-a'].seeks, 1, 'exactly one recovery seek in project A');
    assert.deepEqual(
      await joinDirectory({ pubsub: clientFor('proj-a'), store, subscription: 'dir-x', self: A.id, topic: DIRECTORY_TOPIC, project: 'proj-a', now: NOW + 4000 }),
      { created: false, sought: false },
    );
    assert.equal(state['proj-a'].seeks, 1, 'no duplicate seek in project A');
  });

  test('rotate publishes new card and rotate notices to configured custom topics and rejects malformed config topics in phase 1', async (t) => {
    const w = world(t);
    const r = await setup({ harness: 'codex', ...w.deps(), messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const dir = w.dir('codex');
    const before = identityFromFile(dir);

    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY });
    store.close();

    const pubMark = w.google.published.length;
    const rot = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(rot.ok, true, JSON.stringify(rot.problems));
    const recent = w.google.published.slice(pubMark);
    assert.equal(recent.filter((p) => p.topic === CUSTOM_DIR).length, 1);
    assert.equal(recent.filter((p) => p.topic === CUSTOM_MSG).length, 1);
    assert.equal(recent.filter((p) => p.topic === DIRECTORY_TOPIC || p.topic === MESSAGES_TOPIC).length, 0);

    const doc = await doctor({ harness: 'codex', ...w.deps() });
    assert.equal(doc.ok, true, JSON.stringify(doc.problems));

    // Malformed topic in config.json causes rotate to fail in phase 1 without rotating identity.json
    const cfgFile = path.join(dir, 'config.json');
    const idBefore = fs.readFileSync(path.join(dir, 'identity.json'));
    fs.writeFileSync(cfgFile, `${JSON.stringify({ ...readJson(cfgFile), messagesTopic: 'bad topic' }, null, 2)}\n`, { mode: 0o600 });
    const bad = await rotate({ harness: 'codex', ...w.deps() });
    assert.equal(bad.ok, false);
    assert.equal(bad.rotated, false);
    assert.ok(fs.readFileSync(path.join(dir, 'identity.json')).equals(idBefore));
  });
});

// ------------------------------------------------------------ runtime: mailroom, tool-server, Antigravity, Orca

describe('runtime mailrooms and tool servers honor custom topics from config.json', () => {
  test('startToolServer exchanges cards and notices exclusively on custom topics and rejects invalid topics', { timeout: 30_000 }, async (t) => {
    const s = scratch(t, 'topics-srv-');
    const clock = heldClock(t, NOW);
    const a = makeHome(s, 'home-a', 'claude-code', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    const b = makeHome(s, 'home-b', 'codex', { machine: 'mac-b', account: 'b@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    const google = heldGoogle({ emptyWaitMs: 20, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    for (const x of [a, b]) {
      google.addSubscription(`inbox-${x.id}`);
      google.addSubscription(`dir-${x.id}`);
    }
    const checkA = openStore(path.join(a.dir, 'store.db'));
    const checkB = openStore(path.join(b.dir, 'store.db'));
    s.onCleanup(() => checkA.close());
    s.onCleanup(() => checkB.close());

    const start = async (who) => {
      const { input, output } = mcpStreams();
      const client = onClock(clock, mcpClient(input, output, { timeoutMs: null }), 15_000);
      const pubsub = google.client(who.harness);
      const server = await onTime(clock, startToolServer({
        harness: who.harness,
        home: who.home,
        input,
        output,
        pubsub,
        tokens: TOKENS,
        certs,
        mailroom: FAST,
      }), `${who.harness} tool server start`, START_MS);
      // A case that fails early still closes its servers, on the test's clock.
      const close = stopper(clock, s, `the close of ${who.harness}`, () => {
        client.end();
        return server.closed;
      });
      await client.initialize();
      return { client, server, pubsub, close };
    };

    const srvA = await start(a);
    const srvB = await start(b);
    const clientA = srvA.client;
    const clientB = srvB.client;
    await clientA.text('whoami', { name: 'alpha', chat_ticket: issueTicket(checkA, { chat: 'sess-a' }) });
    await clientB.text('whoami', { name: 'beta', chat_ticket: issueTicket(checkB, { chat: 'sess-b' }) });

    await clock.until(() => getCard(checkA, { code: b.code }) !== null && getCard(checkB, { code: a.code }) !== null, 'cards exchanged on custom directory topic', 10_000);
    await clientA.text('friends', { action: 'add', code: b.code });
    await clientB.text('friends', { action: 'add', code: a.code });
    await clock.until(
      () => checkA.db.prepare(`SELECT state FROM friends WHERE id = ?`).get(b.id)?.state === 'friend' &&
            checkB.db.prepare(`SELECT state FROM friends WHERE id = ?`).get(a.id)?.state === 'friend',
      'mutual friendship on custom messages topic',
      10_000,
    );

    const sent = await clientA.text('send', {
      to: `${b.address}/beta`,
      body: 'hello over custom topics',
      chat_ticket: issueTicket(checkA, { chat: 'sess-a' }),
    });
    assert.ok(sent.startsWith('published'), sent);
    await clock.until(
      () => checkB.db.prepare(`SELECT count(*) AS n FROM messages WHERE kind = 'notice'`).get().n === 1,
      'notice received on B',
      10_000,
    );
    assert.equal(publishedCard(checkA).topic, CUSTOM_DIR);
    assert.equal(publishedCard(checkB).topic, CUSTOM_DIR);
    const inbox = await clientB.text('inbox', { chat_ticket: issueTicket(checkB, { chat: 'sess-b' }) });
    assert.ok(inbox.includes('hello over custom topics'), inbox);

    // Zero publishes ever touched default 'messages' or 'directory'
    const defaultPubs = () => google.published.filter((p) => p.topic === MESSAGES_TOPIC || p.topic === DIRECTORY_TOPIC);
    assert.deepEqual(defaultPubs(), []);
    assert.ok(google.published.some((p) => p.topic === CUSTOM_DIR));
    assert.ok(google.published.some((p) => p.topic === CUSTOM_MSG));
    // Nor later, while both mailrooms go on.
    await watch(clock, AFTER_MS, (ms) => assert.deepEqual(defaultPubs(), [], `no publish on a default topic ${ms} ms later`));

    const quiet = quietFrom(clock, [srvA.pubsub, srvB.pubsub]);
    await atOnce(clock, Promise.all([srvA.close(), srvB.close()]), 'both tool servers closed');
    await quiet('the close of the tool servers');

    // Invalid topics in config.json fail fast before opening store.db
    const bad = makeHome(s, 'home-bad', 'codex', { machine: 'mac-bad', account: 'x@example.com', messagesTopic: 'bad topic' });
    const { input, output } = mcpStreams();
    await assert.rejects(
      startToolServer({ harness: 'codex', home: bad.home, input, output, pubsub: google.client('bad'), tokens: TOKENS, certs, mailroom: FAST }),
      TypeError,
    );
    assert.equal(fs.existsSync(path.join(bad.dir, 'store.db')), false);
  });

  test('startMailroom honors explicit messagesTopic and directoryTopic options', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-mailroom-');
    const clock = heldClock(t, NOW);
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const google = heldGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    const inbox = `inbox-${idText(A.id)}`;
    const dir = `dir-${idText(A.id)}`;
    google.addSubscription(inbox);
    google.addSubscription(dir);
    const pubsub = google.client('room');
    const m = startMailroom({
      store,
      identity: A,
      project: PROJECT,
      address: 'owner/mac-a/codex',
      account: ACCOUNT_A,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: inbox,
      directorySubscription: dir,
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
      certs,
      clock: () => NOW,
      ...FAST,
    });
    const stop = stopper(clock, s, 'mailroom stop', () => m.stop());
    await clock.until(() => pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), 'card on custom directory topic', 3000);
    assert.deepEqual(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    await watch(clock, AFTER_MS, (ms) =>
      assert.deepEqual(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC || p.topic === MESSAGES_TOPIC), [], `no publish on a default topic ${ms} ms later`),
    );
    const quiet = quietFrom(clock, [pubsub]);
    await atOnce(clock, stop(), 'mailroom stop');
    await quiet('the stop');
  });

  test('Antigravity sidecar and tool-server transient drain honor custom topics', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-agy-');
    const clock = heldClock(t, NOW);
    const me = makeHome(s, 'home-agy', 'antigravity', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const google = heldGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);

    // 1) Sidecar publishes card to CUSTOM_DIR
    const sidecarPubsub = google.client('agy-sidecar');
    const sidecar = await onTime(clock, startAntigravityMailroom({
      home: me.home,
      env: {},
      pubsub: sidecarPubsub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ open: false }),
      sendMessage: async () => {},
      mailroom: FAST,
    }), 'sidecar start', START_MS);
    const stopSidecar = stopper(clock, s, 'sidecar stop', () => sidecar.stop());
    await clock.until(() => sidecarPubsub.publishes.some((p) => p.topic === CUSTOM_DIR), 'sidecar card on custom dir topic', 5000);
    assert.deepEqual(sidecarPubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    const quietSidecar = quietFrom(clock, [sidecarPubsub]);
    await atOnce(clock, stopSidecar(), 'sidecar stop');
    await quietSidecar('the sidecar stop');

    // 2) Tool server transient drain (with sidecar stopped) publishes notice to CUSTOM_MSG
    const store = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);
    const { input, output } = mcpStreams();
    const client = onClock(clock, mcpClient(input, output, { timeoutMs: null }), 10_000);
    const srvPubsub = google.client('agy-server');
    const server = await onTime(clock, startAntigravityToolServer({
      home: me.home,
      env: {},
      parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
      input,
      output,
      pubsub: srvPubsub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 5000,
    }), 'agy server start', START_MS);
    const close = stopper(clock, s, 'the close of the agy server', () => {
      client.end();
      return server.closed;
    });
    await client.initialize();
    const res = await client.text('send', {
      from: 'ci',
      reply_to: `${me.address}/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'transient drain custom topic',
    });
    assert.ok(res.startsWith('published'), res);
    assert.equal(srvPubsub.publishes.filter((p) => p.topic === CUSTOM_MSG).length, 1);
    assert.equal(srvPubsub.publishes.filter((p) => p.topic === MESSAGES_TOPIC).length, 0);
    // The drain is over: nothing more goes out, on either topic.
    await watch(clock, AFTER_MS, (ms) => {
      assert.equal(srvPubsub.publishes.filter((p) => p.topic === CUSTOM_MSG).length, 1, `still one notice on ${CUSTOM_MSG} ${ms} ms later`);
      assert.equal(srvPubsub.publishes.filter((p) => p.topic === MESSAGES_TOPIC).length, 0, `none on ${MESSAGES_TOPIC} ${ms} ms later`);
    });
    const quiet = quietFrom(clock, [srvPubsub]);
    await atOnce(clock, close(), 'agy server closed');
    await quiet('the close of the agy server');

    // 3) Invalid topics fail fast before opening store.db
    const bad = makeHome(s, 'home-agy-bad', 'antigravity', { machine: 'mac-a', account: 'a@example.com', messagesTopic: 'bad topic' });
    await assert.rejects(
      startAntigravityMailroom({
        home: bad.home,
        env: {},
        pubsub: google.client('bad'),
        tokens: TOKENS,
        certs,
        checkChat: async () => ({ open: false }),
        sendMessage: async () => {},
        mailroom: FAST,
      }),
      TypeError,
    );
    const badStreams = mcpStreams();
    await assert.rejects(
      startAntigravityToolServer({
        home: bad.home,
        env: {},
        parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
        input: badStreams.input,
        output: badStreams.output,
        pubsub: google.client('bad2'),
        tokens: TOKENS,
        certs,
      }),
      TypeError,
    );
    assert.equal(fs.existsSync(path.join(bad.dir, 'store.db')), false);
  });

  test('Orca mailroom honors custom topics from config.json and rejects invalid topics', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-orca-');
    const clock = heldClock(t, NOW);
    const me = makeHome(s, 'home-orca', 'orca', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const google = heldGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const pubsub = google.client('orca-mailroom');
    const orcaRoom = await onTime(clock, startOrcaMailroom({
      home: me.home,
      orcaBin: '/usr/bin/true',
      orca: async () => ({ ok: true, items: [] }),
      openTerminal: async () => ({ terminalId: 't1' }),
      closeTerminal: async () => {},
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: FAST,
      log: () => {},
    }), 'orca mailroom start', START_MS);
    const stopOrca = stopper(clock, s, 'orca mailroom stop', () => orcaRoom.stop());
    await clock.until(() => pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), 'orca card on custom dir topic', 5000);
    assert.deepEqual(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    const quiet = quietFrom(clock, [pubsub]);
    await atOnce(clock, stopOrca(), 'orca mailroom stop');
    await quiet('the orca mailroom stop');

    const bad = makeHome(s, 'home-orca-bad', 'orca', { machine: 'mac-a', account: 'a@example.com', directoryTopic: 'goog-bad' });
    await assert.rejects(
      startOrcaMailroom({
        home: bad.home,
        orcaBin: '/usr/bin/true',
        orca: async () => ({ ok: true, items: [] }),
        openTerminal: async () => ({ terminalId: 't1' }),
        closeTerminal: async () => {},
        pubsub: google.client('orca-bad'),
        tokens: TOKENS,
        certs,
        mailroom: FAST,
        log: () => {},
      }),
      TypeError,
    );
    assert.equal(fs.existsSync(path.join(bad.dir, 'store.db')), false);
  });

  test('startMailroom rejects invalid, equal, and one-sided colliding topics before touching lease or Pub/Sub, and mailroomOptions cannot override config', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-mailroom-bad-');
    const clock = heldClock(t, NOW);
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const google = heldGoogle({ emptyWaitMs: 10 });
    const pubsub = google.client('bad-room');
    const inbox = `inbox-${idText(A.id)}`;
    const dir = `dir-${idText(A.id)}`;
    google.addSubscription(inbox);
    google.addSubscription(dir);

    for (const opts of [
      { messagesTopic: 'bad topic' },
      { directoryTopic: 'goog-dir' },
      { messagesTopic: 'same-topic', directoryTopic: 'same-topic' },
      { messagesTopic: DIRECTORY_TOPIC },
      { directoryTopic: MESSAGES_TOPIC },
    ]) {
      assert.throws(
        () =>
          startMailroom({
            store,
            identity: A,
            project: PROJECT,
            address: 'owner/mac-a/codex',
            account: ACCOUNT_A,
            pubsub,
            tokens: TOKENS,
            inboxSubscription: inbox,
            directorySubscription: dir,
            certs,
            clock: () => NOW,
            ...FAST,
            ...opts,
          }),
        TypeError,
        `rejects ${JSON.stringify(opts)}`,
      );
    }
    const leaseRow = store.db.prepare('SELECT holder FROM lease WHERE one = 1').get();
    assert.equal(leaseRow?.holder ?? null, null, 'lease untouched on invalid topics');
    assert.deepEqual(pubsub.calls, [], 'zero Pub/Sub calls on invalid topics');

    // mailroomOptions passed to startToolServer / Antigravity sidecar / Orca mailroom cannot overwrite config.json topics
    const overrideOpts = {
      ...FAST,
      messagesTopic: 'bad topic',
      directoryTopic: 'bad topic',
      topics: () => ({ messagesTopic: 'hijack-msg', directoryTopic: 'hijack-dir' }),
    };
    const customGoogle = heldGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    // Every publish of a launcher goes to a topic of its config.json, never to one of overrideOpts.
    const onlyConfigTopics = (pub, who) =>
      assert.deepEqual(pub.publishes.filter((p) => p.topic !== CUSTOM_DIR && p.topic !== CUSTOM_MSG).map((p) => p.topic), [], `${who} published only on its config.json topics`);

    const meCodex = makeHome(s, 'home-ovr-codex', 'codex', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meCodex.id}`);
    customGoogle.addSubscription(`dir-${meCodex.id}`);
    const codexStreams = mcpStreams();
    const codexPub = customGoogle.client('ovr-codex');
    const codexSrv = await onTime(clock, startToolServer({
      harness: 'codex',
      home: meCodex.home,
      input: codexStreams.input,
      output: codexStreams.output,
      pubsub: codexPub,
      tokens: TOKENS,
      certs,
      mailroom: overrideOpts,
    }), 'codex tool server start', START_MS);
    const closeCodex = stopper(clock, s, 'the close of the codex tool server', () => {
      codexStreams.input.end();
      return codexSrv.closed;
    });
    await clock.until(() => codexPub.publishes.some((p) => p.topic === CUSTOM_DIR), 'tool-server kept config topic', 3000);
    onlyConfigTopics(codexPub, 'the codex tool server');
    const quietCodex = quietFrom(clock, [codexPub]);
    await atOnce(clock, closeCodex(), 'codex closed');
    await quietCodex('the close of the codex tool server');

    const meAgy = makeHome(s, 'home-ovr-agy', 'antigravity', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meAgy.id}`);
    customGoogle.addSubscription(`dir-${meAgy.id}`);
    const agyPub = customGoogle.client('ovr-agy');
    const agySidecar = await onTime(clock, startAntigravityMailroom({
      home: meAgy.home,
      env: {},
      pubsub: agyPub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ open: false }),
      sendMessage: async () => {},
      mailroom: overrideOpts,
    }), 'sidecar start', START_MS);
    const stopAgy = stopper(clock, s, 'sidecar stop', () => agySidecar.stop());
    await clock.until(() => agyPub.publishes.some((p) => p.topic === CUSTOM_DIR), 'sidecar kept config topic', 3000);
    onlyConfigTopics(agyPub, 'the Antigravity sidecar');
    const quietAgy = quietFrom(clock, [agyPub]);
    await atOnce(clock, stopAgy(), 'sidecar stopped');
    await quietAgy('the sidecar stop');

    const meOrca = makeHome(s, 'home-ovr-orca', 'orca', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meOrca.id}`);
    customGoogle.addSubscription(`dir-${meOrca.id}`);
    const orcaPub = customGoogle.client('ovr-orca');
    const orcaRoom = await onTime(clock, startOrcaMailroom({
      home: meOrca.home,
      orcaBin: '/usr/bin/true',
      orca: async () => ({ ok: true, items: [] }),
      openTerminal: async () => ({ terminalId: 't1' }),
      closeTerminal: async () => {},
      pubsub: orcaPub,
      tokens: TOKENS,
      certs,
      mailroom: overrideOpts,
      log: () => {},
    }), 'orca mailroom start', START_MS);
    const stopOrca = stopper(clock, s, 'orca mailroom stop', () => orcaRoom.stop());
    await clock.until(() => orcaPub.publishes.some((p) => p.topic === CUSTOM_DIR), 'orca kept config topic', 3000);
    onlyConfigTopics(orcaPub, 'the Orca mailroom');
    const quietOrca = quietFrom(clock, [orcaPub]);
    await atOnce(clock, stopOrca(), 'orca stopped');
    await quietOrca('the orca mailroom stop');
  });

  test('all enabled production launchers reject colliding topics before creating any Pub/Sub client', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-launchers-');
    let created = 0;
    const countingFactory = () => {
      created += 1;
      throw new Error('makePubSub must not be called when topics are invalid');
    };

    const cases = [
      ['core/tool-server.js', 'codex', (home) => {
        const { input, output } = mcpStreams();
        return coreServerMain(['--harness', 'codex', '--home', home], { input, output, makePubSub: countingFactory, tokens: TOKENS, certs });
      }],
      ['plugins/claude-code/scripts/server.js', 'claude-code', (home) => {
        const { input, output } = mcpStreams();
        return claudeServerMain({
          home,
          env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
          input,
          output,
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
        });
      }],
      ['plugins/codex/scripts/server.js', 'codex', (home) => {
        const { input, output } = mcpStreams();
        return codexServerMain({
          home,
          env: {},
          parentExecutable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
          input,
          output,
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
        });
      }],
      ['plugins/copilot/scripts/server.js', 'copilot', (home) => {
        const { input, output } = mcpStreams();
        return copilotServerMain({
          home,
          env: {},
          gate: () => true,
          input,
          output,
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
        });
      }],
      ['plugins/antigravity/scripts/server.js', 'antigravity', (home) => {
        const { input, output } = mcpStreams();
        return agyServerMain({
          home,
          env: {},
          parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
          input,
          output,
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
        });
      }],
      ['plugins/antigravity/sidecars/mailroom/main.js', 'antigravity', (home) =>
        startAntigravityMailroom({
          home,
          env: {},
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
          checkChat: async () => ({ open: false }),
          sendMessage: async () => {},
          mailroom: FAST,
        })
      ],
      ['plugins/orca/bin/mailroom.js', 'orca', (home) => {
        const { input, output } = mcpStreams();
        return orcaMailroomMain({
          home,
          input,
          output,
          orcaBin: '/usr/bin/true',
          orca: async () => ({ ok: true, items: [] }),
          channel: { openTerminal: async () => ({ terminalId: 't1' }), closeTerminal: async () => {} },
          makePubSub: countingFactory,
          tokens: TOKENS,
          certs,
        });
      }],
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const [label, harness, launch] = cases[i];
      // One-sided collision: messagesTopic === 'directory' with directoryTopic omitted
      const me = makeHome(s, `launcher-${i}`, harness, { machine: 'mac-a', account: 'a@example.com', messagesTopic: DIRECTORY_TOPIC });
      await assert.rejects(launch(me.home), TypeError, `${label} rejects colliding topic`);
      assert.equal(created, 0, `${label} created 0 Pub/Sub clients`);
      assert.equal(fs.existsSync(path.join(me.dir, 'store.db')), false, `${label} did not create store.db`);
    }
  });

  // The first setup runs before the test's clock is held (helpers/setup-fakes.js
  // runs its fake gcloud as child processes on the real clock). From the tool
  // server on, the clock is the test's. The setup in the middle waits on no
  // timer here, so that clock stands still while its child processes run.
  test('live mailroom picks up a messages-only topic switch from setup without restart', { skip: SKIP, timeout: 20_000 }, async (t) => {
    const w = world(t);
    const r1 = await setup({ harness: 'codex', ...w.deps() });
    assert.equal(r1.ok, true, JSON.stringify(r1.problems));
    const dir = w.dir('codex');
    const me = identityFromFile(dir);
    const clock = heldClock(t, w.T);

    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);

    const pubsub = w.google.makePubSub({ project: PROJECT, account: OWNER });
    const { input, output } = mcpStreams();
    const client = onClock(clock, mcpClient(input, output, { timeoutMs: null }), 10_000);
    const server = await onTime(clock, startToolServer({
      harness: 'codex',
      home: w.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: FAST,
    }), 'live server start', START_MS);
    const close = stopper(clock, w.s, 'the close of the live server', () => {
      client.end();
      return server.closed;
    });
    await client.initialize();
    await clock.until(() => server.mailroom.state === 'active', 'live mailroom active', 3000);

    // 1) Notice before switch goes to default 'messages'
    const pubMark1 = w.google.published.length;
    const firstSend = await client.text('send', {
      from: 'ci',
      reply_to: `owner/mac-mini/codex/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'before switch',
    });
    assert.ok(firstSend.startsWith('published'), firstSend);
    assert.equal(w.google.published.slice(pubMark1).filter((p) => p.topic === MESSAGES_TOPIC).length, 1);

    // 2) Delete inbox-<id> and run messages-only setup while the mailroom STILL holds the lease
    w.google.remove(`inbox-${me.id}`);
    const r2 = await setup({ harness: 'codex', ...w.deps(), messagesTopic: CUSTOM_MSG });
    assert.equal(r2.ok, true, JSON.stringify(r2.problems));
    assert.equal(r2.card, 'fresh', 'directory card stayed fresh while lease was held');
    assert.equal(server.mailroom.state, 'active', 'mailroom still running');

    // 3) Next notice on the SAME running mailroom immediately publishes to CUSTOM_MSG
    const pubMark2 = w.google.published.length;
    const secondSend = await client.text('send', {
      from: 'ci',
      reply_to: `owner/mac-mini/codex/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'after switch',
    });
    assert.ok(secondSend.startsWith('published'), secondSend);
    const afterPubs = () => w.google.published.slice(pubMark2);
    assert.equal(afterPubs().filter((p) => p.topic === CUSTOM_MSG).length, 1, 'published to new messages topic');
    assert.equal(afterPubs().filter((p) => p.topic === MESSAGES_TOPIC).length, 0, 'nothing sent to old messages topic');
    // Nor later, while the mailroom goes on.
    await watch(clock, AFTER_MS, (ms) => {
      assert.equal(afterPubs().filter((p) => p.topic === CUSTOM_MSG).length, 1, `still one notice on the new messages topic ${ms} ms later`);
      assert.equal(afterPubs().filter((p) => p.topic === MESSAGES_TOPIC).length, 0, `nothing sent to old messages topic ${ms} ms later`);
    });

    const quiet = quietFrom(clock, [w.google]);
    await atOnce(clock, close(), 'live server closed');
    await quiet('the close of the live server');
  });

  test('live mailroom and Antigravity transient drain refuse to publish to new topics when project changes in config.json', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-proj-switch-');
    const clock = heldClock(t, NOW);
    const me = makeHome(s, 'home-codex', 'codex', { machine: 'mac-a', account: 'a@example.com' });
    const googleA = heldGoogle({ emptyWaitMs: 10 });
    googleA.addSubscription(`inbox-${me.id}`);
    googleA.addSubscription(`dir-${me.id}`);
    const pubsubA = googleA.client('proj-a');
    const { input, output } = mcpStreams();
    const client = onClock(clock, mcpClient(input, output, { timeoutMs: null }), 10_000);
    const errors = [];
    const states = [];
    const server = await onTime(clock, startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      pubsub: pubsubA,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 200,
      mailroom: { ...FAST, onError: (e) => errors.push(e), onState: (next) => states.push(next) },
    }), 'project switch server start', START_MS);
    const close = stopper(clock, s, 'the close of the project switch server', () => {
      client.end();
      return server.closed;
    });
    await client.initialize();
    await clock.until(() => server.mailroom.state === 'active', 'active on project A', 3000);
    const store = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);

    // Simulate setup switching to project-b with custom topics
    const cfgFile = path.join(me.dir, 'config.json');
    const updated = { ...readJson(cfgFile), project: 'project-b', messagesTopic: 'team-b', directoryTopic: 'people-b' };
    fs.writeFileSync(cfgFile, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });

    await clock.until(() => server.mailroom.state === 'standby' && states.at(-1) === 'standby', 'mailroom suspended on project change', 3000);
    const stateMark = states.length;
    const callsAfterSuspend = pubsubA.calls.length;
    const refused = await client.call('send', {
      from: 'ci',
      reply_to: `${me.address}/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'must not route to project A',
    });
    assert.equal(refused.isError, true, `the send is refused: ${textOf(refused)}`);
    // The standby loop reads config.json again on each round and tells onError again. The
    // mailroom gets many rounds (acquireEveryMs 30) and the whole submit deadline (200 ms)
    // to call Pub/Sub or turn active; each millisecond is checked.
    const roundsMark = errors.length;
    await watch(clock, AFTER_MS, (ms) => {
      assert.deepEqual(states.slice(stateMark), [], `mailroom stayed in standby without returning to active while project mismatched (${ms} ms after the send)`);
      assert.equal(pubsubA.publishes.filter((p) => p.topic === 'team-b' || p.topic === 'people-b').length, 0);
      assert.equal(pubsubA.calls.length, callsAfterSuspend, `no further Pub/Sub calls after project change (${ms} ms after the send)`);
    });
    assert.ok(errors.length >= roundsMark + 2, `standby rounds ran after the send (${errors.length - roundsMark})`);
    assert.ok(errors.some((e) => /restart/i.test(e.message)), JSON.stringify(errors.map((e) => e.message)));
    const quiet = quietFrom(clock, [pubsubA]);
    await atOnce(clock, close(), 'project switch server closed');
    await quiet('the close of the project switch server');

    // Antigravity transient drain also refuses to publish to new topic on old project client
    const agy = makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-a', account: 'a@example.com' });
    const agyStore = openStore(path.join(agy.dir, 'store.db'));
    s.onCleanup(() => agyStore.close());
    befriendOn(agyStore, agy.identity, B);
    const agyPub = googleA.client('agy-proj-a');
    const agyStreams = mcpStreams();
    const agyClient = onClock(clock, mcpClient(agyStreams.input, agyStreams.output, { timeoutMs: null }), 10_000);
    const agyServer = await onTime(clock, startAntigravityToolServer({
      home: agy.home,
      env: {},
      parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
      input: agyStreams.input,
      output: agyStreams.output,
      pubsub: agyPub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 150,
    }), 'agy server start', START_MS);
    const closeAgy = stopper(clock, s, 'the close of the agy server', () => {
      agyClient.end();
      return agyServer.closed;
    });
    await agyClient.initialize();
    const agyCfgFile = path.join(agy.dir, 'config.json');
    fs.writeFileSync(
      agyCfgFile,
      `${JSON.stringify({ ...readJson(agyCfgFile), project: 'project-b', messagesTopic: 'team-b' }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const agyRefused = await agyClient.call('send', {
      from: 'ci',
      reply_to: `${agy.address}/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'must not drain to project A',
    });
    assert.equal(agyRefused.isError, true, `the Antigravity send is refused: ${textOf(agyRefused)}`);
    assert.deepEqual(agyPub.publishes, [], 'Antigravity transient drain published nothing on project switch');
    // Past the submit deadline (150 ms) and the drain's lease retry: no call at any millisecond.
    await watch(clock, AFTER_MS, (ms) => {
      assert.deepEqual(agyPub.publishes, [], `Antigravity transient drain published nothing on project switch (${ms} ms after the send)`);
      assert.deepEqual(agyPub.calls, [], `no Pub/Sub call by the Antigravity tool server (${ms} ms after the send)`);
    });
    const quietAgy = quietFrom(clock, [agyPub]);
    await atOnce(clock, closeAgy(), 'agy server closed');
    await quietAgy('the close of the agy server');
  });

  test('live mailroom suspends all Pub/Sub activity when config.json is replaced with null, array, or colliding topics, and resumes when repaired', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-invalid-reload-');
    const clock = heldClock(t, NOW);
    const me = makeHome(s, 'home-codex', 'codex', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const cfgFile = path.join(me.dir, 'config.json');
    const validRaw = fs.readFileSync(cfgFile, 'utf8');
    const google = heldGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const pubsub = google.client('live-custom');
    const { input, output } = mcpStreams();
    const client = onClock(clock, mcpClient(input, output, { timeoutMs: null }), 10_000);
    const errors = [];
    const states = [];
    const server = await onTime(clock, startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      // The send after the repair waits for the mailroom to publish; this deadline is far beyond
      // the bound of that answer on the test's clock, so the mailroom's work decides it, never
      // the deadline.
      submitTimeoutMs: 600_000,
      mailroom: { ...FAST, onError: (e) => errors.push(e), onState: (next) => states.push(next) },
    }), 'invalid-reload server start', START_MS);
    const close = stopper(clock, s, 'the close of the invalid-reload server', () => {
      client.end();
      return server.closed;
    });
    await client.initialize();
    await clock.until(() => server.mailroom.state === 'active' && pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), 'active on custom topics', 3000);
    const store = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);

    const defaultPubs = () => pubsub.publishes.filter((p) => p.topic === MESSAGES_TOPIC || p.topic === DIRECTORY_TOPIC);
    for (const badContent of [
      'null\n',
      '[]\n',
      `${JSON.stringify({ ...JSON.parse(validRaw), messagesTopic: 'same-topic', directoryTopic: 'same-topic' }, null, 2)}\n`,
    ]) {
      fs.writeFileSync(cfgFile, badContent, { mode: 0o600 });
      await clock.until(() => server.mailroom.state === 'standby' && states.at(-1) === 'standby', `suspended for ${badContent.trim()}`, 3000);
      const stateMark = states.length;
      const callCount = pubsub.calls.length;
      const refused = await client.call('send', {
        from: 'ci',
        reply_to: `${me.address}/ci/home`,
        to: 'owner/mac-b/codex/kq',
        body: 'must not publish while config invalid',
      });
      assert.equal(refused.isError, true, `the send is refused while config is ${badContent.trim()}: ${textOf(refused)}`);
      // The standby loop reads config.json again on each round and tells onError again. The
      // mailroom gets many rounds (acquireEveryMs 30) to call Pub/Sub or turn active; each
      // millisecond is checked.
      const roundsMark = errors.length;
      await watch(clock, AFTER_MS, (ms) => {
        assert.deepEqual(
          states.slice(stateMark),
          [],
          `mailroom stayed in standby without returning to active while config is ${badContent.trim()} (${ms} ms after the send)`,
        );
        assert.equal(pubsub.calls.length, callCount, `zero Pub/Sub calls while config is ${badContent.trim()} (${ms} ms after the send)`);
        assert.deepEqual(defaultPubs(), [], 'never fell back to default topics');
      });
      assert.ok(errors.length >= roundsMark + 2, `standby rounds ran while config is ${badContent.trim()} (${errors.length - roundsMark})`);
    }

    // Repairing config.json resumes normal active mailroom operation (positive contrast).
    const beforeRepairMark = states.length;
    fs.writeFileSync(cfgFile, validRaw, { mode: 0o600 });
    await clock.until(() => server.mailroom.state === 'active', 'resumed after valid config restored', 3000);
    assert.deepEqual(states.slice(beforeRepairMark), ['active'], 'repairing config.json records active transition');
    const res = await client.text('send', {
      from: 'ci',
      reply_to: `${me.address}/ci/home`,
      to: 'owner/mac-b/codex/kq',
      body: 'resumed on custom topic',
    });
    assert.ok(res.startsWith('published'), res);
    assert.ok(pubsub.publishes.some((p) => p.topic === CUSTOM_MSG));
    assert.deepEqual(defaultPubs(), []);
    const quiet = quietFrom(clock, [pubsub]);
    await atOnce(clock, close(), 'invalid-reload server closed');
    await quiet('the close of the invalid-reload server');
  });

  test('held directory pull releases lease immediately on project switch and commits or acknowledges nothing when late batch arrives', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-held-pull-');
    const clock = heldClock(t, NOW);
    const me = makeHome(s, 'home-held', 'codex', { machine: 'mac-a', account: 'a@example.com' });
    const dirSub = `dir-${me.id}`;
    let releasePull;
    let pullEntered = false;
    const acks = [];
    const calls = [];
    const pubsub = {
      calls,
      async publish(topic, messages, opts) {
        opts?.guard?.();
        calls.push({ op: 'publish', topic });
        return messages.map((_, i) => `m${i}`);
      },
      async pull(sub, opts) {
        // Check guard BEFORE the wait only, matching production core/pubsub.js.
        opts?.guard?.();
        calls.push({ op: 'pull', sub });
        if (sub === dirSub && !releasePull) {
          pullEntered = true;
          return await new Promise((resolve) => { releasePull = resolve; });
        }
        // Every other pull is an empty long poll that ends when the active run ends.
        const signal = opts?.signal;
        if (!signal) throw new Error(`fake pull of ${sub} needs opts.signal`);
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return [];
      },
      async acknowledge(sub, ackIds, opts) {
        opts?.guard?.();
        calls.push({ op: 'acknowledge', sub });
        acks.push({ sub, ackIds });
      },
      async seek(sub, time, opts) {
        opts?.guard?.();
        calls.push({ op: 'seek', sub });
      },
    };

    // The server tells of the project change on its stderr; the test keeps that line out of its output.
    const stderr = sink();
    const { input, output } = mcpStreams();
    const server = await onTime(clock, startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      stderr,
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...FAST, takeoverMs: 45_000, renewMs: 50 },
    }), 'held-pull server start', START_MS);
    // A held pull is let go first (a no-op once the case has let it go).
    const close = stopper(clock, s, 'the close of the held-pull server', () => {
      releasePull?.([]);
      input.end();
      return server.closed;
    });
    const storeCheck = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => storeCheck.close());
    const rival = new Lease(storeCheck, { holder: 'rival-holder', takeoverMs: 45_000, renewMs: 60_000 });
    s.onCleanup(() => rival.release());

    await clock.until(() => pullEntered, 'held directory pull started', 3000);
    assert.equal(rival.tryAcquire(), false, 'old mailroom holds lease while pull is open');

    // Switch project in config.json while the directory pull is still open
    const cfgFile = path.join(me.dir, 'config.json');
    fs.writeFileSync(
      cfgFile,
      `${JSON.stringify({ ...readJson(cfgFile), project: 'project-b', directoryTopic: 'people-b' }, null, 2)}\n`,
      { mode: 0o600 },
    );

    // Even BEFORE the held pull returns, the old mailroom must release the lease
    // so a second holder can acquire it immediately without waiting takeoverMs.
    await clock.until(() => rival.tryAcquire() === true, 'rival acquired lease while pull still held', 3000);

    // Now deliver a nonempty card batch on the late pull from project A
    const peerCardMsg = cardOf(B);
    releasePull([{ ackId: 'late-ack-1', messageId: 'late-1', data: peerCardMsg.data, attributes: peerCardMsg.attributes }]);
    await clock.until(() => server.mailroom.state === 'standby', 'old mailroom entered standby', 3000);
    rival.release();
    const quiet = quietFrom(clock, [pubsub]);
    // server.closed: the mailroom has stopped, with all its loops and card refreshes ended,
    // so whatever it did with the late batch is done.
    await atOnce(clock, close(), 'held-pull server closed');
    await quiet('the close of the held-pull server');

    assert.equal(getCard(storeCheck, { id: B.id }), null, 'late pull committed nothing to store');
    assert.deepEqual(acks, [], 'late pull acknowledged nothing');
  });

  // Driven purely by kick() and explicit onState / onError callbacks: every
  // timing of the mailroom is 60 s, and the test's clock does not move while
  // it waits for a transition, so each must come at once, without a timer.
  // Proves startMailroom never briefly returns to active or takes the lease
  // while topics() throws (2026-12-31).
  test('startMailroom stays in standby without transitioning to active or taking the lease while topics() throws, and returns to active once valid again', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-standby-invalid-');
    const clock = heldClock(t, NOW);
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const inboxSub = `inbox-${idText(A.id)}`;
    const dirSub = `dir-${idText(A.id)}`;
    const leaseRow = () => store.db.prepare('SELECT holder, generation FROM lease WHERE one = 1').get();

    const states = [];
    const errors = [];
    // The state or count comes without the clock moving.
    const waitForState = async (predicate, what) => {
      await clock.runDue();
      assert.ok(predicate(), `${what}: not at once on the test's clock (states ${JSON.stringify(states)})`);
    };
    const waitForErrorCount = async (count, what) => {
      await clock.runDue();
      assert.ok(errors.length >= count, `${what}: not at once on the test's clock (${errors.length} errors)`);
    };

    let configValid = true;
    const topics = () => {
      if (!configValid) throw new TypeError('config.json invalid');
      return { messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR };
    };

    const pubsubCalls = [];
    const pubsub = {
      calls: pubsubCalls,
      async publish(topic, messages, opts) {
        opts?.guard?.();
        pubsubCalls.push({ op: 'publish', topic });
        return messages.map((_, i) => `m${i}`);
      },
      async pull(sub, opts) {
        opts?.guard?.();
        pubsubCalls.push({ op: 'pull', sub });
        const signal = opts?.signal;
        if (!signal) throw new Error(`fake pull of ${sub} needs opts.signal`);
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return [];
      },
      async acknowledge(sub, ackIds, opts) {
        opts?.guard?.();
        pubsubCalls.push({ op: 'acknowledge', sub, ackIds });
      },
      async seek(sub, time, opts) {
        opts?.guard?.();
        pubsubCalls.push({ op: 'seek', sub });
      },
    };

    const m = startMailroom({
      store,
      identity: A,
      project: PROJECT,
      address: 'owner/mac-a/codex',
      account: ACCOUNT_A,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: inboxSub,
      directorySubscription: dirSub,
      topics,
      certs,
      clock: () => NOW,
      holder: 'room-standby-test',
      takeoverMs: 60_000,
      renewMs: 60_000,
      acquireEveryMs: 60_000,
      pollMs: 60_000,
      retryMs: 60_000,
      minEmptyGapMs: 60_000,
      onState: (next) => states.push(next),
      onError: (err) => errors.push(err),
    });
    const stop = stopper(clock, s, 'mailroom stop', () => m.stop());

    // 1) Starts valid: observes standby then active, and holds the lease.
    await waitForState(() => states.at(-1) === 'active', 'initial active state');
    assert.deepEqual(states, ['standby', 'active'], 'initial transitions are standby then active');
    assert.equal(m.state, 'active');
    assert.equal(m.lease.held, true);
    assert.equal(leaseRow()?.holder, 'room-standby-test');

    // 2) topics() switches to throwing: kick() transitions to standby and releases the lease.
    configValid = false;
    const beforeStandby = states.length;
    m.kick();
    await waitForState(() => states.length > beforeStandby && states.at(-1) === 'standby', 'transition to standby on invalid topics');
    assert.deepEqual(states.slice(beforeStandby), ['standby']);
    assert.equal(m.state, 'standby');
    assert.equal(m.lease.held, false);
    assert.equal(leaseRow()?.holder ?? null, null, 'lease released on invalid topics');
    assert.ok(errors.length >= 1, 'onError reported invalid topics');

    // 3) Two more kick() cycles while topics() still throws: never returns to active or acquires the lease.
    const standbyStateMark = states.length;
    const standbyGen = leaseRow()?.generation ?? 0;
    const callsAfterStandby = pubsubCalls.length;
    for (let round = 1; round <= 2; round += 1) {
      const targetErrors = errors.length + 1;
      m.kick();
      await waitForErrorCount(targetErrors, `invalid-config standby round ${round}`);
      assert.deepEqual(states.slice(standbyStateMark), [], `no state transition during invalid round ${round}`);
      assert.equal(m.state, 'standby');
      assert.equal(m.lease.held, false);
      assert.equal(leaseRow()?.holder ?? null, null, `lease not held during invalid round ${round}`);
      assert.equal(leaseRow()?.generation ?? 0, standbyGen, `lease never acquired during invalid round ${round}`);
      assert.equal(pubsubCalls.length, callsAfterStandby, `no Pub/Sub calls during invalid round ${round}`);
    }

    // 4) Positive contrast: topics() returns valid topics again, kick() transitions back to active and holds lease.
    configValid = true;
    const beforeResume = states.length;
    m.kick();
    await waitForState(() => states.length > beforeResume && states.at(-1) === 'active', 'return to active once topics valid again');
    assert.deepEqual(states.slice(beforeResume), ['active'], 'resumes cleanly to active');
    assert.equal(m.state, 'active');
    assert.equal(m.lease.held, true);
    assert.equal(leaseRow()?.holder, 'room-standby-test');

    const quiet = quietFrom(clock, [pubsub]);
    await atOnce(clock, stop(), 'mailroom stop');
    await quiet('the stop');
  });
});
