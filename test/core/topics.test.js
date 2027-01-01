// Tests for configurable Pub/Sub topic overrides (`messagesTopic` and
// `directoryTopic` in config.json; `--messages-topic` and `--directory-topic`
// on `heyfleet setup`) across core and plugins.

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
import { assertNoCliOrders, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';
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
import { scratch, waitFor } from './helpers/procs.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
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

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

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
    const refusedText = refused.problems.join('\n');
    assertNoCliOrders(refused.problems, 'topics switch refusal');
    assert.ok(refusedText.includes(`inbox-${me.id}`), refusedText);
    assert.ok(refusedText.includes(`dir-${me.id}`), refusedText);
    assert.ok(refusedText.includes(PROJECT), refusedText);
    assert.match(
      refusedText,
      /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i,
      refusedText,
    );
    assert.match(refusedText, /\b(?:user|you|yourself|Google Cloud Console)\b/i, refusedText);
    assert.match(refusedText, PLAIN_SETUP_RETRY, refusedText);
    assert.ok(
      refused.problems.some((p) => p.includes(CUSTOM_MSG) && p.includes(CUSTOM_DIR)),
      JSON.stringify(refused.problems),
    );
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
    const refusedResetText = refusedReset.problems.join('\n');
    assertNoCliOrders(refusedReset.problems, 'topics reset refusal');
    assert.ok(refusedResetText.includes(`inbox-${me.id}`), refusedResetText);
    assert.ok(refusedResetText.includes(`dir-${me.id}`), refusedResetText);
    assert.ok(refusedResetText.includes(PROJECT), refusedResetText);
    assert.match(
      refusedResetText,
      /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i,
      refusedResetText,
    );
    assert.match(refusedResetText, /\b(?:user|you|yourself|Google Cloud Console)\b/i, refusedResetText);
    assert.match(refusedResetText, PLAIN_SETUP_RETRY, refusedResetText);
    assert.ok(
      refusedReset.problems.some(
        (p) => p.includes(MESSAGES_TOPIC) && p.includes(DIRECTORY_TOPIC),
      ),
      JSON.stringify(refusedReset.problems),
    );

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
    const startServer = async (handler) => {
      const sockets = new Set();
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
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
      return `http://127.0.0.1:${server.address().port}`;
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
      const endpoint = await startServer((req, res) => {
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
      const ps = createPubSub({
        project: PROJECT,
        account: OWNER,
        tokens: fakeTokens,
        endpoint,
        attempts: 3,
        sleep: async () => {},
      });
      const out1 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW,
        sleep: async () => {},
      });
      assert.equal(puts, 2, 'client retried PUT after cut-off body and hit 409');
      assert.deepEqual(out1, { created: false, sought: true });
      assert.equal(seeks, 1, 'sought once on recovery from cut-off create');

      const out2 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      });
      assert.deepEqual(out2, { created: false, sought: false });
      assert.equal(seeks, 1, 'no second seek on repeat run');
    }

    // Case B: PUT creates subscription then times out -> next run sees existing subscription and still seeks.
    // The test decides when the create times out: it fires the create's timeout signal once the
    // fake server has the PUT. Every other request runs on the client's normal timeout, which
    // never fires here. The server then ends the PUT's connection, so a client that ignored
    // the timeout signal fails with another code instead of hanging.
    {
      const { store } = setupStore(t, { prefix: 'topics-timeout-', acquire: false });
      storeCard(store, readCard(cardOf(B)));
      let exists = false;
      let seeks = 0;
      let createTimeout = null;
      const timeoutSignal = (ms, op) => {
        if (op !== 'createSubscription') return AbortSignal.timeout(ms);
        createTimeout = new AbortController();
        return createTimeout.signal;
      };
      const endpoint = await startServer((req, res) => {
        if (req.method === 'GET' && req.url.endsWith('/subscriptions/dir-x')) {
          if (!exists) return sendJson(res, 404, { error: { code: 404 } });
          return sendJson(res, 200, subShape(CUSTOM_DIR));
        }
        if (req.method === 'PUT' && req.url.endsWith('/subscriptions/dir-x')) {
          exists = true;
          createTimeout?.abort(new DOMException('create timed out', 'TimeoutError'));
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
        timeoutSignal,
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

      const out2 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      });
      assert.deepEqual(out2, { created: false, sought: true });
      assert.equal(seeks, 1, 'sought once on recovery after timed-out create');

      const out3 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 2000,
        sleep: async () => {},
      });
      assert.deepEqual(out3, { created: false, sought: false });
      assert.equal(seeks, 1, 'no second seek on third run');
    }

    // Case C: PUT creates subscription then returns HTTP 499 (cancelled) -> next run still seeks once across two reruns
    {
      const { store } = setupStore(t, { prefix: 'topics-499-', acquire: false });
      storeCard(store, readCard(cardOf(B)));
      let exists = false;
      let seeks = 0;
      const endpoint = await startServer((req, res) => {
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
      const ps = createPubSub({
        project: PROJECT,
        account: OWNER,
        tokens: fakeTokens,
        endpoint,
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

      const out2 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 1000,
        sleep: async () => {},
      });
      assert.deepEqual(out2, { created: false, sought: true });
      assert.equal(seeks, 1, 'sought once on recovery after HTTP 499 create');

      const out3 = await joinDirectory({
        pubsub: ps,
        store,
        subscription: 'dir-x',
        self: A.id,
        topic: CUSTOM_DIR,
        project: PROJECT,
        now: NOW + 2000,
        sleep: async () => {},
      });
      assert.deepEqual(out3, { created: false, sought: false });
      assert.equal(seeks, 1, 'no second seek on second rerun');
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
    const a = makeHome(s, 'home-a', 'claude-code', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    const b = makeHome(s, 'home-b', 'codex', { machine: 'mac-b', account: 'b@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    const google = fakeGoogle({ emptyWaitMs: 20, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    for (const x of [a, b]) {
      google.addSubscription(`inbox-${x.id}`);
      google.addSubscription(`dir-${x.id}`);
    }
    const checkA = openStore(path.join(a.dir, 'store.db'));
    const checkB = openStore(path.join(b.dir, 'store.db'));
    s.onCleanup(() => checkA.close());
    s.onCleanup(() => checkB.close());

    const ends = [];
    const start = async (who) => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 15_000 });
      const server = await startToolServer({
        harness: who.harness,
        home: who.home,
        input,
        output,
        pubsub: google.client(who.harness),
        tokens: TOKENS,
        certs,
        mailroom: FAST,
      });
      ends.push(async () => {
        client.end();
        await within(server.closed, 5000, `${who.harness} closed`);
      });
      await client.initialize();
      return client;
    };

    try {
      const clientA = await start(a);
      const clientB = await start(b);
      await clientA.text('whoami', { name: 'alpha', chat_ticket: issueTicket(checkA, { chat: 'sess-a' }) });
      await clientB.text('whoami', { name: 'beta', chat_ticket: issueTicket(checkB, { chat: 'sess-b' }) });

      await waitFor(() => getCard(checkA, { code: b.code }) !== null && getCard(checkB, { code: a.code }) !== null, {
        timeoutMs: 10_000,
        what: 'cards exchanged on custom directory topic',
      });
      await clientA.text('friends', { action: 'add', code: b.code });
      await clientB.text('friends', { action: 'add', code: a.code });
      await waitFor(
        () => checkA.db.prepare(`SELECT state FROM friends WHERE id = ?`).get(b.id)?.state === 'friend' &&
              checkB.db.prepare(`SELECT state FROM friends WHERE id = ?`).get(a.id)?.state === 'friend',
        { timeoutMs: 10_000, what: 'mutual friendship on custom messages topic' },
      );

      const sent = await clientA.text('send', {
        to: `${b.address}/beta`,
        body: 'hello over custom topics',
        chat_ticket: issueTicket(checkA, { chat: 'sess-a' }),
      });
      assert.ok(sent.startsWith('published'), sent);
      await waitFor(
        () => checkB.db.prepare(`SELECT count(*) AS n FROM messages WHERE kind = 'notice'`).get().n === 1,
        { timeoutMs: 10_000, what: 'notice received on B' },
      );
      assert.equal(publishedCard(checkA).topic, CUSTOM_DIR);
      assert.equal(publishedCard(checkB).topic, CUSTOM_DIR);
      const inbox = await clientB.text('inbox', { chat_ticket: issueTicket(checkB, { chat: 'sess-b' }) });
      assert.ok(inbox.includes('hello over custom topics'), inbox);

      // Zero publishes ever touched default 'messages' or 'directory'
      const defaultPubs = google.published.filter((p) => p.topic === MESSAGES_TOPIC || p.topic === DIRECTORY_TOPIC);
      assert.deepEqual(defaultPubs, []);
      assert.ok(google.published.some((p) => p.topic === CUSTOM_DIR));
      assert.ok(google.published.some((p) => p.topic === CUSTOM_MSG));
    } finally {
      for (const end of ends) await end();
    }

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
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const google = fakeGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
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
    try {
      await waitFor(() => pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 3000, what: 'card on custom directory topic' });
      assert.deepEqual(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    } finally {
      await within(m.stop(), 5000, 'mailroom stop');
    }
  });

  test('Antigravity sidecar and tool-server transient drain honor custom topics', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-agy-');
    const me = makeHome(s, 'home-agy', 'antigravity', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const google = fakeGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);

    // 1) Sidecar publishes card to CUSTOM_DIR
    const sidecarPubsub = google.client('agy-sidecar');
    const sidecar = await startAntigravityMailroom({
      home: me.home,
      env: {},
      pubsub: sidecarPubsub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ open: false }),
      sendMessage: async () => {},
      mailroom: FAST,
    });
    try {
      await waitFor(() => sidecarPubsub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 5000, what: 'sidecar card on custom dir topic' });
      assert.deepEqual(sidecarPubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    } finally {
      await within(sidecar.stop(), 5000, 'sidecar stop');
    }

    // 2) Tool server transient drain (with sidecar stopped) publishes notice to CUSTOM_MSG
    const store = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const srvPubsub = google.client('agy-server');
    const server = await startAntigravityToolServer({
      home: me.home,
      env: {},
      parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
      input,
      output,
      pubsub: srvPubsub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 5000,
    });
    try {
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
    } finally {
      client.end();
      await within(server.closed, 5000, 'agy server closed');
    }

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
    const me = makeHome(s, 'home-orca', 'orca', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const google = fakeGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const pubsub = google.client('orca-mailroom');
    const orcaRoom = await startOrcaMailroom({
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
    });
    try {
      await waitFor(() => pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 5000, what: 'orca card on custom dir topic' });
      assert.deepEqual(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC), []);
    } finally {
      await within(orcaRoom.stop(), 5000, 'orca mailroom stop');
    }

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
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const google = fakeGoogle({ emptyWaitMs: 10 });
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
    const customGoogle = fakeGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });

    const meCodex = makeHome(s, 'home-ovr-codex', 'codex', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meCodex.id}`);
    customGoogle.addSubscription(`dir-${meCodex.id}`);
    const codexStreams = mcpStreams();
    const codexPub = customGoogle.client('ovr-codex');
    const codexSrv = await startToolServer({
      harness: 'codex',
      home: meCodex.home,
      input: codexStreams.input,
      output: codexStreams.output,
      pubsub: codexPub,
      tokens: TOKENS,
      certs,
      mailroom: overrideOpts,
    });
    try {
      await waitFor(() => codexPub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 3000, what: 'tool-server kept config topic' });
    } finally {
      codexStreams.input.end();
      await within(codexSrv.closed, 5000, 'codex closed');
    }

    const meAgy = makeHome(s, 'home-ovr-agy', 'antigravity', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meAgy.id}`);
    customGoogle.addSubscription(`dir-${meAgy.id}`);
    const agyPub = customGoogle.client('ovr-agy');
    const agySidecar = await startAntigravityMailroom({
      home: meAgy.home,
      env: {},
      pubsub: agyPub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ open: false }),
      sendMessage: async () => {},
      mailroom: overrideOpts,
    });
    try {
      await waitFor(() => agyPub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 3000, what: 'sidecar kept config topic' });
    } finally {
      await within(agySidecar.stop(), 5000, 'sidecar stopped');
    }

    const meOrca = makeHome(s, 'home-ovr-orca', 'orca', { machine: 'mac-a', account: 'a@example.com', messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    customGoogle.addSubscription(`inbox-${meOrca.id}`);
    customGoogle.addSubscription(`dir-${meOrca.id}`);
    const orcaPub = customGoogle.client('ovr-orca');
    const orcaRoom = await startOrcaMailroom({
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
    });
    try {
      await waitFor(() => orcaPub.publishes.some((p) => p.topic === CUSTOM_DIR), { timeoutMs: 3000, what: 'orca kept config topic' });
    } finally {
      await within(orcaRoom.stop(), 5000, 'orca stopped');
    }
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

  test('live mailroom picks up a messages-only topic switch from setup without restart', { skip: SKIP, timeout: 20_000 }, async (t) => {
    const w = world(t);
    const r1 = await setup({ harness: 'codex', ...w.deps() });
    assert.equal(r1.ok, true, JSON.stringify(r1.problems));
    const dir = w.dir('codex');
    const me = identityFromFile(dir);

    const store = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);

    const pubsub = w.google.makePubSub({ project: PROJECT, account: OWNER });
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const server = await startToolServer({
      harness: 'codex',
      home: w.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: FAST,
    });
    try {
      await client.initialize();
      await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 3000, what: 'live mailroom active' });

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
      const afterPubs = w.google.published.slice(pubMark2);
      assert.equal(afterPubs.filter((p) => p.topic === CUSTOM_MSG).length, 1, 'published to new messages topic');
      assert.equal(afterPubs.filter((p) => p.topic === MESSAGES_TOPIC).length, 0, 'nothing sent to old messages topic');
    } finally {
      client.end();
      await within(server.closed, 5000, 'live server closed');
    }
  });

  test('live mailroom and Antigravity transient drain refuse to publish to new topics when project changes in config.json', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-proj-switch-');
    const me = makeHome(s, 'home-codex', 'codex', { machine: 'mac-a', account: 'a@example.com' });
    const googleA = fakeGoogle({ emptyWaitMs: 10 });
    googleA.addSubscription(`inbox-${me.id}`);
    googleA.addSubscription(`dir-${me.id}`);
    const pubsubA = googleA.client('proj-a');
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const errors = [];
    const states = [];
    const server = await startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      pubsub: pubsubA,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 200,
      mailroom: { ...FAST, onError: (e) => errors.push(e), onState: (next) => states.push(next) },
    });
    try {
      await client.initialize();
      await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 3000, what: 'active on project A' });
      const store = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => store.close());
      befriendOn(store, me.identity, B);

      // Simulate setup switching to project-b with custom topics
      const cfgFile = path.join(me.dir, 'config.json');
      const updated = { ...readJson(cfgFile), project: 'project-b', messagesTopic: 'team-b', directoryTopic: 'people-b' };
      fs.writeFileSync(cfgFile, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });

      await waitFor(() => server.mailroom.state === 'standby' && states.at(-1) === 'standby', { timeoutMs: 3000, what: 'mailroom suspended on project change' });
      const stateMark = states.length;
      const callsAfterSuspend = pubsubA.calls.length;
      await client.call('send', {
        from: 'ci',
        reply_to: `${me.address}/ci/home`,
        to: 'owner/mac-b/codex/kq',
        body: 'must not route to project A',
      });
      // The standby loop reads config.json again on each round and tells onError again. Two more
      // rounds after the send give the mailroom its chance to call Pub/Sub; a call ends the wait at once.
      const roundsMark = errors.length;
      await waitFor(() => pubsubA.calls.length > callsAfterSuspend || errors.length >= roundsMark + 2, {
        timeoutMs: 3000,
        what: 'two standby rounds after the send, or a Pub/Sub call',
      });
      assert.deepEqual(states.slice(stateMark), [], 'mailroom stayed in standby without returning to active while project mismatched');
      assert.equal(pubsubA.publishes.filter((p) => p.topic === 'team-b' || p.topic === 'people-b').length, 0);
      assert.equal(pubsubA.calls.length, callsAfterSuspend, 'no further Pub/Sub calls after project change');
      assert.ok(errors.some((e) => /restart/i.test(e.message)), JSON.stringify(errors.map((e) => e.message)));
    } finally {
      client.end();
      await within(server.closed, 5000, 'project switch server closed');
    }

    // Antigravity transient drain also refuses to publish to new topic on old project client
    const agy = makeHome(s, 'home-agy', 'antigravity', { machine: 'mac-a', account: 'a@example.com' });
    const agyStore = openStore(path.join(agy.dir, 'store.db'));
    s.onCleanup(() => agyStore.close());
    befriendOn(agyStore, agy.identity, B);
    const agyPub = googleA.client('agy-proj-a');
    const agyStreams = mcpStreams();
    const agyClient = mcpClient(agyStreams.input, agyStreams.output, { timeoutMs: 10_000 });
    const agyServer = await startAntigravityToolServer({
      home: agy.home,
      env: {},
      parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
      input: agyStreams.input,
      output: agyStreams.output,
      pubsub: agyPub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 150,
    });
    try {
      await agyClient.initialize();
      const cfgFile = path.join(agy.dir, 'config.json');
      fs.writeFileSync(
        cfgFile,
        `${JSON.stringify({ ...readJson(cfgFile), project: 'project-b', messagesTopic: 'team-b' }, null, 2)}\n`,
        { mode: 0o600 },
      );
      await agyClient.call('send', {
        from: 'ci',
        reply_to: `${agy.address}/ci/home`,
        to: 'owner/mac-b/codex/kq',
        body: 'must not drain to project A',
      });
      assert.deepEqual(agyPub.publishes, [], 'Antigravity transient drain published nothing on project switch');
    } finally {
      agyClient.end();
      await within(agyServer.closed, 5000, 'agy server closed');
    }
  });

  test('live mailroom suspends all Pub/Sub activity when config.json is replaced with null, array, or colliding topics, and resumes when repaired', { timeout: 20_000 }, async (t) => {
    const s = scratch(t, 'topics-invalid-reload-');
    const me = makeHome(s, 'home-codex', 'codex', {
      machine: 'mac-a',
      account: 'a@example.com',
      messagesTopic: CUSTOM_MSG,
      directoryTopic: CUSTOM_DIR,
    });
    const cfgFile = path.join(me.dir, 'config.json');
    const validRaw = fs.readFileSync(cfgFile, 'utf8');
    const google = fakeGoogle({ emptyWaitMs: 10, messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const pubsub = google.client('live-custom');
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const errors = [];
    const states = [];
    const server = await startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      // The send after the repair waits for the mailroom to publish; this deadline is far beyond
      // the test's own limit, so the mailroom's work decides that answer, never the clock.
      submitTimeoutMs: 600_000,
      mailroom: { ...FAST, onError: (e) => errors.push(e), onState: (next) => states.push(next) },
    });
    try {
      await client.initialize();
      await waitFor(() => server.mailroom.state === 'active' && pubsub.publishes.some((p) => p.topic === CUSTOM_DIR), {
        timeoutMs: 3000,
        what: 'active on custom topics',
      });
      const store = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => store.close());
      befriendOn(store, me.identity, B);

      for (const badContent of [
        'null\n',
        '[]\n',
        `${JSON.stringify({ ...JSON.parse(validRaw), messagesTopic: 'same-topic', directoryTopic: 'same-topic' }, null, 2)}\n`,
      ]) {
        fs.writeFileSync(cfgFile, badContent, { mode: 0o600 });
        await waitFor(() => server.mailroom.state === 'standby' && states.at(-1) === 'standby', { timeoutMs: 3000, what: `suspended for ${badContent.trim()}` });
        const stateMark = states.length;
        const callCount = pubsub.calls.length;
        await client.call('send', {
          from: 'ci',
          reply_to: `${me.address}/ci/home`,
          to: 'owner/mac-b/codex/kq',
          body: 'must not publish while config invalid',
        });
        // The standby loop reads config.json again on each round and tells onError again. Two more
        // rounds after the send give the mailroom its chance to call Pub/Sub; a call ends the wait at once.
        const roundsMark = errors.length;
        await waitFor(() => pubsub.calls.length > callCount || errors.length >= roundsMark + 2, {
          timeoutMs: 3000,
          what: `two standby rounds after the send, or a Pub/Sub call, while config is ${badContent.trim()}`,
        });
        assert.deepEqual(
          states.slice(stateMark),
          [],
          `mailroom stayed in standby without returning to active while config is ${badContent.trim()}`,
        );
        assert.equal(pubsub.calls.length, callCount, `zero Pub/Sub calls while config is ${badContent.trim()}`);
        assert.deepEqual(
          pubsub.publishes.filter((p) => p.topic === MESSAGES_TOPIC || p.topic === DIRECTORY_TOPIC),
          [],
          'never fell back to default topics',
        );
      }

      // Repairing config.json resumes normal active mailroom operation (positive contrast).
      const beforeRepairMark = states.length;
      fs.writeFileSync(cfgFile, validRaw, { mode: 0o600 });
      await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 3000, what: 'resumed after valid config restored' });
      assert.deepEqual(states.slice(beforeRepairMark), ['active'], 'repairing config.json records active transition');
      const res = await client.text('send', {
        from: 'ci',
        reply_to: `${me.address}/ci/home`,
        to: 'owner/mac-b/codex/kq',
        body: 'resumed on custom topic',
      });
      assert.ok(res.startsWith('published'), res);
      assert.ok(pubsub.publishes.some((p) => p.topic === CUSTOM_MSG));
      assert.deepEqual(pubsub.publishes.filter((p) => p.topic === MESSAGES_TOPIC || p.topic === DIRECTORY_TOPIC), []);
    } finally {
      client.end();
      await within(server.closed, 5000, 'invalid-reload server closed');
    }
  });

  test('held directory pull releases lease immediately on project switch and commits or acknowledges nothing when late batch arrives', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-held-pull-');
    const me = makeHome(s, 'home-held', 'codex', { machine: 'mac-a', account: 'a@example.com' });
    const dirSub = `dir-${me.id}`;
    let releasePull;
    let pullEntered;
    const pullStarted = new Promise((resolve) => { pullEntered = resolve; });
    const acks = [];
    const pubsub = {
      async publish(topic, messages, opts) {
        opts?.guard?.();
        return messages.map((_, i) => `m${i}`);
      },
      async pull(sub, opts) {
        // Check guard BEFORE the wait only, matching production core/pubsub.js.
        opts?.guard?.();
        if (sub === dirSub && !releasePull) {
          pullEntered();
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
        acks.push({ sub, ackIds });
      },
      async seek(sub, time, opts) {
        opts?.guard?.();
      },
    };

    const { input, output } = mcpStreams();
    const server = await startToolServer({
      harness: 'codex',
      home: me.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...FAST, takeoverMs: 45_000, renewMs: 50 },
    });
    const storeCheck = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => storeCheck.close());
    const rival = new Lease(storeCheck, { holder: 'rival-holder', takeoverMs: 45_000, renewMs: 60_000 });
    s.onCleanup(() => rival.release());
    try {
      await within(pullStarted, 3000, 'held directory pull started');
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
      await waitFor(() => rival.tryAcquire() === true, { timeoutMs: 3000, what: 'rival acquired lease while pull still held' });

      // Now deliver a nonempty card batch on the late pull from project A
      const peerCardMsg = cardOf(B);
      releasePull([{ ackId: 'late-ack-1', messageId: 'late-1', data: peerCardMsg.data, attributes: peerCardMsg.attributes }]);
      await waitFor(() => server.mailroom.state === 'standby', { timeoutMs: 3000, what: 'old mailroom entered standby' });
    } finally {
      releasePull?.([]);
      rival.release();
      input.end();
      await within(server.closed, 5000, 'held-pull server closed');
    }

    // server.closed: the mailroom has stopped, with all its loops and card refreshes ended,
    // so whatever it did with the late batch is done.
    assert.equal(getCard(storeCheck, { id: B.id }), null, 'late pull committed nothing to store');
    assert.deepEqual(acks, [], 'late pull acknowledged nothing');
  });

  // Driven purely by kick() and explicit onState / onError callbacks with no
  // sleeps or wall-clock waits: proves startMailroom never briefly returns to
  // active or takes the lease while topics() throws (2026-12-31).
  test('startMailroom stays in standby without transitioning to active or taking the lease while topics() throws, and returns to active once valid again', { timeout: 15_000 }, async (t) => {
    const s = scratch(t, 'topics-standby-invalid-');
    const store = openStore(path.join(s.dir, 'store.db'));
    s.onCleanup(() => store.close());
    const inboxSub = `inbox-${idText(A.id)}`;
    const dirSub = `dir-${idText(A.id)}`;
    const leaseRow = () => store.db.prepare('SELECT holder, generation FROM lease WHERE one = 1').get();

    const states = [];
    const errors = [];
    const stateWaiters = [];
    const errorWaiters = [];
    const notify = (waiters) => {
      for (const fn of [...waiters]) fn();
    };
    const waitForState = (predicate, what) => within(new Promise((resolve) => {
      if (predicate()) return resolve();
      const check = () => {
        if (predicate()) {
          stateWaiters.splice(stateWaiters.indexOf(check), 1);
          resolve();
        }
      };
      stateWaiters.push(check);
    }), 5000, what);
    const waitForErrorCount = (count, what) => within(new Promise((resolve) => {
      if (errors.length >= count) return resolve();
      const check = () => {
        if (errors.length >= count) {
          errorWaiters.splice(errorWaiters.indexOf(check), 1);
          resolve();
        }
      };
      errorWaiters.push(check);
    }), 5000, what);

    let configValid = true;
    const topics = () => {
      if (!configValid) throw new TypeError('config.json invalid');
      return { messagesTopic: CUSTOM_MSG, directoryTopic: CUSTOM_DIR };
    };

    const pubsubCalls = [];
    const pubsub = {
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
      onState: (next) => {
        states.push(next);
        notify(stateWaiters);
      },
      onError: (err) => {
        errors.push(err);
        notify(errorWaiters);
      },
    });
    try {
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
    } finally {
      await within(m.stop(), 5000, 'mailroom stop');
    }
  });
});
