// Tests that open apps stop when setup changes the address (person or
// machine). Written by another author than the code.
//
// Requirements covered (spec identity-and-friends "Open apps stop when setup
// changes the address"):
//   1. core/pubsub.js `topicsReader(dir, initialConfig)`:
//      - Throws Error with code 'HEYFLEET_CONFIG_CHANGED' and plain-words
//        advice `quit <App> and open it again` (naming Claude, Codex, Orca,
//        Antigravity, or GitHub Copilot when harness is known, or `the app`
//        otherwise; naming cause; no account email or secret) when `person`,
//        `machine`, `project`, `account`, or `robot` changes — including when
//        `person` or `machine` is removed (missing where it stood before) or
//        added where it was missing before.
//      - Does NOT throw on letter-case or surrounding-space variations of
//        `person`/`machine`, or repeat rewrites with the same `person` and
//        `machine` (including fallback/topic changes).
//      - Throws cleanly on missing/corrupt/invalid config.json without quoting
//        raw file contents.
//   2. core/mailroom.js `startMailroom` with `topicsReader`:
//      - When a real card refresh becomes due AFTER `config.json` changes
//        `machine` or `person` (with or without a newer card in store.db, and
//        without calling `kick()`), publishes NO card with the old address,
//        stops Pub/Sub activity, releases the lease, enters 'standby', and
//        reports `HEYFLEET_CONFIG_CHANGED` with `quit Codex and open it again`.
//      - Also stops when `person` or `machine` is removed or added where it
//        was missing before.
//      - Harmless config variations (case/whitespace, fallback-only edits with
//        the same person/machine) keep mailroom active.
//   3. core/tools.js `createTools({ ..., checkConfig })`:
//      - When config changes `person`, `machine` (including missing <-> present),
//        `project`, `account`, or `robot`, `whoami` and `send` (identified,
//        temporary, retry) refuse with `quit <App> and open it again`, without
//        returning/embedding the old address, email, or secret, without writing
//        `chats`, enqueueing an outbox row, or calling `kick`.
//      - Unreadable/invalid config.json causes `whoami` and `send` to refuse
//        cleanly without quoting raw file contents.
//      - Omitting `checkConfig` or applying harmless config variations keeps
//        `whoami` and `send` working normally.
//   4. core/setup.js `setup()` and core/cli.js `main()`:
//      - Changing `--machine`, `--person`, both, or filling in a missing
//        `person`/`machine` on an already set up identity adds one single-line
//        note `quit <App> and open it again` (naming the app for all five
//        harnesses; no account email or secret) and CLI prints `note: ...` on
//        stdout (or stderr if Phase 2 fails after writing config.json).
//      - Fresh setup, interrupted setup without config.json, Phase 1 failure,
//        repeat setup with same person/machine (including case/whitespace
//        equivalence), or changing only project/fallback/robot/topics emit NO
//        restart note.
//      - Concurrent setups: emits the note ONLY when this run actually replaced
//        the on-disk `config.json` with another address.
//      - Combines cleanly with the note on an unchecked topic (HTTP 403).
//
// No real time decides a result: the mailroom and send cases run on a clock
// that only the test moves (fixtures/held-clock.js), and the setup cases run
// their commands with no deadline.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import { topicsReader, MESSAGES_TOPIC, DIRECTORY_TOPIC } from '../../core/pubsub.js';
import { startMailroom } from '../../core/mailroom.js';
import { createTools } from '../../core/tools.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { setup } from '../../core/setup.js';
import { main as cliMain } from '../../core/cli.js';
import {
  CARD_REFRESH_MS,
  makeCard,
  readCard,
  storeCard,
  recordPublishedCard,
  cardKeys,
} from '../../core/directory.js';
import { setChat, chatIdentity } from '../../core/chats.js';
import { openStore } from '../../core/store.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { idText } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import { scratch } from './helpers/procs.js';
import { heldClock, countReads } from './fixtures/held-clock.js';
import { fakeGoogle } from './helpers/google.js';
import {
  A,
  B,
  NOW,
  ACCOUNT_A,
  certs,
  setup as setupStore,
} from './helpers/messages.js';
import { befriendOn, fakeHolder, notices as noticeRows } from './helpers/peers.js';
import {
  SKIP,
  OWNER,
  OTHER,
  ROBOT,
  PROJECT,
  world,
  assertNoSecrets,
  deepText,
  sink,
} from './helpers/setup-fakes.js';

const T = { timeout: 30_000 };
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 80, minEmptyGapMs: 10 };
// How long a refresh case watches, from its card's due moment, for a Pub/Sub
// call that must not come after the stop: a call that something queued at the
// stop with a shorter wait than this runs inside the watch.
const AFTER_STOP_MS = 320;
const ADDRESS_A = 'owner/mac-a/codex';
const ROBOT_A = 'mac-a-msg@example-project.iam.gserviceaccount.com';
const ROBOT_B = 'mac-b-msg@example-project.iam.gserviceaccount.com';
const RAW_SECRET_MARKER = 'RAW-CONFIG-SECRET-DO-NOT-LEAK-4242';
const C1 = '0b7f9a52-6c1e-4d0b-8f3e-000000014201';
const C2 = '0b7f9a52-6c1e-4d0b-8f3e-000000014202';

const APP_BY_HARNESS = Object.freeze({
  'claude-code': 'Claude',
  codex: 'Codex',
  orca: 'Orca',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
});

const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('no live Google token in these tests');
  },
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function baseConfig(over = {}) {
  const cfg = {
    v: 1,
    harness: 'codex',
    person: 'owner',
    machine: 'mac-a',
    project: PROJECT,
    account: ACCOUNT_A,
    robot: null,
    fallback: 'main',
    ...over,
  };
  for (const [k, v] of Object.entries(cfg)) {
    if (v === undefined) delete cfg[k];
  }
  return cfg;
}

function writeConfig(dir, cfg) {
  fs.mkdirSync(dir, { recursive: true });
  const clean = { ...cfg };
  for (const [k, v] of Object.entries(clean)) {
    if (v === undefined) delete clean[k];
  }
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
  return clean;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function leaseHolder(store) {
  return store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;
}

function makeSignedCard(identity, { address, account = ACCOUNT_A, now = NOW + 1000 } = {}) {
  return makeCard({ identity, address, account, now }).card;
}

function assertQuitAdvice(text, { what, app = 'Codex' }) {
  const re = new RegExp(`\\bquit ${escapeRe(app)} and open it again\\b`, 'i');
  assert.match(text, re, `${what}: must tell user to "quit ${app} and open it again", got: ${text}`);
  assert.ok(text.includes(app), `${what}: must include exact app name "${app}", got: ${text}`);
}

function assertRestartMessage(text, { what, app = 'Codex', causePattern, forbidden = [] }) {
  assert.equal(typeof text, 'string', `${what}: expected string message`);
  assertQuitAdvice(text, { what, app });
  if (causePattern) {
    assert.match(text, causePattern, `${what}: must name the cause (${causePattern}), got: ${text}`);
  }
  for (const bad of [ACCOUNT_A, OWNER, OTHER, ROBOT, ROBOT_A, ROBOT_B, RAW_SECRET_MARKER, ...forbidden]) {
    assert.ok(!text.includes(bad), `${what}: must not leak "${bad}", got: ${text}`);
  }
  assertNoSecrets(text, what);
}

function assertRestartNote(note, { what = 'restart note', app = 'Codex', expectedAddress } = {}) {
  assert.equal(typeof note, 'string', `${what}: expected string`);
  assert.ok(!note.includes('\n'), `${what}: must be a single line: ${JSON.stringify(note)}`);
  assertQuitAdvice(note, { what, app });
  assert.match(note, /address|person|machine/i, `${what}: must explain address change: ${note}`);
  if (expectedAddress) {
    assert.ok(note.includes(expectedAddress), `${what}: must include new address "${expectedAddress}", got: ${note}`);
  }
  for (const bad of [OWNER, OTHER, ROBOT, ACCOUNT_A]) {
    assert.ok(!note.includes(bad), `${what}: must not contain account (${bad}): ${note}`);
  }
  assertNoSecrets(note, what);
}

// ============================================================ 1. core/pubsub.js topicsReader

describe('core/pubsub.js topicsReader detects address and config changes', () => {
  test('throws HEYFLEET_CONFIG_CHANGED when machine or person changes, is removed, becomes blank, or is added where missing', async (t) => {
    const cases = [
      ['machine changed', {}, { machine: 'mac-b' }, /address|machine/i],
      ['person changed', {}, { person: 'alice' }, /address|person/i],
      ['both person and machine changed', {}, { person: 'alice', machine: 'mac-b' }, /address|person|machine/i],
      ['machine removed (missing where it stood before)', {}, { machine: undefined }, /address|machine/i],
      ['person removed (missing where it stood before)', {}, { person: undefined }, /address|person/i],
      ['machine blanked to whitespace (missing where it stood before)', {}, { machine: '   ' }, /address|machine/i],
      ['person blanked to empty string (missing where it stood before)', {}, { person: '' }, /address|person/i],
      ['machine added where it was missing before', { machine: undefined }, { machine: 'mac-a' }, /address|machine/i],
      ['person added where it was missing before', { person: undefined }, { person: 'owner' }, /address|person/i],
    ];
    for (const [label, startOver, patch, causePattern] of cases) {
      await t.test(label, (st) => {
        const s = scratch(st, 'issue142-tr-');
        const initial = writeConfig(s.dir, baseConfig(startOver));
        const readTopics = topicsReader(s.dir, initial);
        assert.deepEqual(readTopics(), { messagesTopic: MESSAGES_TOPIC, directoryTopic: DIRECTORY_TOPIC });

        writeConfig(s.dir, { ...initial, ...patch });
        let caught;
        try {
          readTopics();
        } catch (e) {
          caught = e;
        }
        assert.ok(caught instanceof Error, `${label}: expected Error`);
        assert.equal(caught.code, 'HEYFLEET_CONFIG_CHANGED', `${label}: expected code HEYFLEET_CONFIG_CHANGED, got ${caught.code}`);
        assertRestartMessage(caught.message, { what: label, app: 'Codex', causePattern });
      });
    }
  });

  test('names the app in "quit <App> and open it again" for all five harnesses, and "the app" when unknown or omitted', (t) => {
    const cases = [
      ...Object.entries(APP_BY_HARNESS),
      ['unknown-harness', 'the app'],
      [undefined, 'the app'],
    ];
    for (const [harness, app] of cases) {
      const s = scratch(t, 'issue142-tr-app-');
      const initial = writeConfig(s.dir, baseConfig({ harness }));
      const readTopics = topicsReader(s.dir, initial);
      writeConfig(s.dir, { ...initial, machine: 'mac-b' });
      let caught;
      try {
        readTopics();
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof Error, `harness=${harness}: expected Error`);
      assert.equal(caught.code, 'HEYFLEET_CONFIG_CHANGED');
      assertRestartMessage(caught.message, {
        what: `topicsReader(harness=${String(harness)})`,
        app,
        causePattern: /address|machine/i,
      });
    }
  });

  test('throws HEYFLEET_CONFIG_CHANGED when project, account, or robot changes in config.json', (t) => {
    const cases = [
      ['project changed', { project: 'other-project' }, /project/i],
      ['account changed', { account: OTHER }, /account/i],
      ['robot added', { robot: ROBOT_B }, /robot/i],
      ['robot changed', { robot: ROBOT_B }, /robot/i, { robot: ROBOT_A }],
      ['robot removed', { robot: null }, /robot/i, { robot: ROBOT_A }],
    ];
    for (const [label, patch, causePattern, startOver = {}] of cases) {
      const s = scratch(t, 'issue142-tr-cfg-');
      const initial = writeConfig(s.dir, baseConfig(startOver));
      const readTopics = topicsReader(s.dir, initial);
      assert.deepEqual(readTopics(), { messagesTopic: MESSAGES_TOPIC, directoryTopic: DIRECTORY_TOPIC });

      writeConfig(s.dir, { ...initial, ...patch });
      let caught;
      try {
        readTopics();
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof Error, `${label}: expected Error`);
      assert.equal(caught.code, 'HEYFLEET_CONFIG_CHANGED', `${label}: expected code HEYFLEET_CONFIG_CHANGED, got ${caught.code}`);
      assertRestartMessage(caught.message, { what: label, app: 'Codex', causePattern });
    }
  });

  test('harmless config variations (case/whitespace, fallback/topic-only edits with same names) do NOT throw', (t) => {
    // 1. Different letter case and surrounding whitespace on person and machine
    {
      const s = scratch(t, 'issue142-tr-case-');
      const initial = writeConfig(s.dir, baseConfig({ person: 'owner', machine: 'mac-a' }));
      const readTopics = topicsReader(s.dir, initial);
      for (const patch of [
        { person: 'Owner', machine: 'MAC-A' },
        { person: '  OWNER  ', machine: '  mac-a\t' },
        { person: 'owner', machine: 'mac-a', fallback: 'ops' },
        { person: 'owner', machine: 'mac-a', messagesTopic: 'team-msg', directoryTopic: 'team-dir' },
      ]) {
        writeConfig(s.dir, { ...initial, ...patch });
        const got = readTopics();
        assert.equal(got.messagesTopic, patch.messagesTopic ?? MESSAGES_TOPIC);
        assert.equal(got.directoryTopic, patch.directoryTopic ?? DIRECTORY_TOPIC);
      }
    }

    // 2. Initial config has uppercase/spaces, reloaded has normalized lowercase
    {
      const s = scratch(t, 'issue142-tr-norm-');
      const initial = writeConfig(s.dir, baseConfig({ person: ' Owner ', machine: ' MAC-A ' }));
      const readTopics = topicsReader(s.dir, initial);
      writeConfig(s.dir, baseConfig({ person: 'owner', machine: 'mac-a' }));
      assert.deepEqual(readTopics(), { messagesTopic: MESSAGES_TOPIC, directoryTopic: DIRECTORY_TOPIC });
    }
  });

  test('unreadable or corrupt config.json throws cleanly without quoting raw file contents', (t) => {
    const s = scratch(t, 'issue142-tr-bad-');
    const initial = writeConfig(s.dir, baseConfig());
    const readTopics = topicsReader(s.dir, initial);

    fs.writeFileSync(path.join(s.dir, 'config.json'), `{ broken json "${RAW_SECRET_MARKER}"`, { mode: 0o600 });
    let caught;
    try {
      readTopics();
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error, 'expected Error on corrupt JSON');
    assert.ok(!caught.message.includes(RAW_SECRET_MARKER), `must not quote raw file content: ${caught.message}`);
  });
});

// ============================================================ 2. core/mailroom.js startMailroom

describe('running mailroom stops on person or machine change without republishing old address', () => {
  // A REAL card refresh becomes due AFTER config.json changes (NO kick(),
  // pollMs longer than refresh delay so startCardRefresh's own tick() fires first).
  for (const [label, patch, newAddress, storeNewerCard, causePattern] of [
    ['machine changes mac-a -> mac-b (with newer card stored)', { machine: 'mac-b' }, 'owner/mac-b/codex', true, /address|machine/i],
    ['machine changes mac-a -> mac-b (without newer card stored)', { machine: 'mac-b' }, 'owner/mac-b/codex', false, /address|machine/i],
    ['person changes owner -> alice (with newer card stored)', { person: 'alice' }, 'alice/mac-a/codex', true, /address|person/i],
  ]) {
    test(`startMailroom: when ${label} and a real card refresh becomes due, publishes no old-address card, stops Pub/Sub, releases lease, enters standby, and reports quit advice`, T, async (t) => {
      const s = scratch(t, 'issue142-mr-refresh-');
      const clock = heldClock(t, NOW);
      const initial = writeConfig(s.dir, baseConfig());
      const storeFile = path.join(s.dir, 'store.db');
      const store = openStore(storeFile);
      const checkStore = openStore(storeFile);
      s.onCleanup(() => checkStore.close());
      s.onCleanup(() => store.close());

      // Pre-seed store.db with A's card created (CARD_REFRESH_MS - REFRESH_LEAD_MS) ago,
      // matching recordPublishedCard for ADDRESS_A, so the initial refresh check
      // sees it as fresh and schedules the real card refresh tick for then.
      const REFRESH_LEAD_MS = 5000;
      const seededCard = makeSignedCard(A, { address: ADDRESS_A, now: NOW - CARD_REFRESH_MS + REFRESH_LEAD_MS });
      storeCard(store, seededCard);
      recordPublishedCard(store, {
        project: PROJECT,
        address: ADDRESS_A,
        account: ACCOUNT_A,
        code: friendCode({ id: A.id, ...cardKeys(A) }),
      });

      const google = fakeGoogle({ emptyWaitMs: 10 });
      const inboxSub = `inbox-${idText(A.id)}`;
      const dirSub = `dir-${idText(A.id)}`;
      google.addSubscription(inboxSub);
      google.addSubscription(dirSub);
      const pubsub = google.client('mailroom-refresh');
      const errors = [];

      const m = startMailroom({
        store,
        identity: A,
        project: PROJECT,
        address: ADDRESS_A,
        account: ACCOUNT_A,
        pubsub,
        tokens: TOKENS,
        inboxSubscription: inboxSub,
        directorySubscription: dirSub,
        topics: topicsReader(s.dir, initial),
        certs,
        clock: () => Date.now(),
        onError: (e) => errors.push(e),
        ...FAST,
        // All much longer than REFRESH_LEAD_MS: after its first look no loop
        // pulls, publishes or reads config.json again before the card is due,
        // so only startCardRefresh's own scheduled tick() can see the change.
        pollMs: 30_000,
        retryMs: 30_000,
        minEmptyGapMs: 30_000,
      });
      s.onCleanup(() => clock.finish(m.stop(), 'mailroom stop', 5000));

      // The first pulls and the initial refresh check run (seeing the
      // pre-seeded card is fresh and scheduling the refresh).
      await clock.advance(100);
      assert.equal(m.state, 'active', 'mailroom active');
      assert.ok(pubsub.pulls >= 2, 'both subscriptions were pulled');
      assert.equal(
        pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length,
        0,
        'pre-seeded card should still be fresh on startup',
      );
      assert.notEqual(leaseHolder(checkStore), null, 'active mailroom holds the lease');

      // Immediately change config.json (NO m.kick()!).
      writeConfig(s.dir, { ...initial, ...patch });
      if (storeNewerCard) {
        const newerCard = makeSignedCard(A, { address: newAddress, now: Date.now() });
        storeCard(checkStore, newerCard);
        recordPublishedCard(checkStore, {
          project: PROJECT,
          address: newAddress,
          account: ACCOUNT_A,
          code: friendCode({ id: A.id, ...cardKeys(A) }),
        });
      }

      // Up to the last millisecond before the refresh is due, nothing has
      // looked at the change.
      const pullsAtChange = pubsub.pulls;
      await clock.advance(NOW + REFRESH_LEAD_MS - 1 - Date.now());
      assert.equal(m.state, 'active', 'still active just before the refresh is due');
      assert.deepEqual(errors, [], 'nothing saw the change before the refresh was due');
      assert.equal(pubsub.pulls, pullsAtChange, 'no loop pulled before the refresh was due');

      // The refresh is due now: its tick() sees the change (right) or
      // publishes a card (the bug).
      await clock.advance(1);

      const publishedCards = pubsub.publishes
        .filter((p) => p.topic === DIRECTORY_TOPIC)
        .map((p) => readCard(p.messages[0]).address);
      assert.deepEqual(
        publishedCards,
        [],
        `must NOT publish a card with the old address when scheduled refresh becomes due (got: ${JSON.stringify(publishedCards)})`,
      );

      assert.equal(m.state, 'standby', 'mailroom must enter standby when refresh sees config changed');
      assert.equal(leaseHolder(checkStore), null, 'mailroom releases the lease');

      const callsAfterStop = pubsub.calls.length;
      const configReads = countReads(t, path.join(s.dir, 'config.json'));
      await clock.advance(AFTER_STOP_MS); // many acquireEveryMs rounds, to verify no late publish or pull
      assert.ok(configReads() >= 3, `standby rounds ran (config.json read ${configReads()} times)`);
      assert.equal(pubsub.calls.length, callsAfterStop, 'no further Pub/Sub calls after entering standby');
      assert.equal(
        pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length,
        0,
        'no card published in standby',
      );

      const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(cfgErr, `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(errors.map((e) => ({ code: e?.code, msg: e?.message })))}`);
      assertRestartMessage(cfgErr.message, { what: `mailroom refresh onError (${label})`, app: 'Codex', causePattern });
    });
  }

  test('startMailroom stops when machine or person is removed or added where missing before', T, async (t) => {
    for (const [label, startOver, patch, causePattern] of [
      ['machine removed from config.json', {}, { machine: undefined }, /address|machine/i],
      ['person removed from config.json', {}, { person: undefined }, /address|person/i],
      ['machine added where missing before', { machine: undefined }, { machine: 'mac-a' }, /address|machine/i],
      ['person added where missing before', { person: undefined }, { person: 'owner' }, /address|person/i],
    ]) {
      await t.test(label, async (st) => {
        const s = scratch(st, 'issue142-mr-miss-');
        const clock = heldClock(st, NOW);
        const initial = writeConfig(s.dir, baseConfig(startOver));
        const storeFile = path.join(s.dir, 'store.db');
        const store = openStore(storeFile);
        const checkStore = openStore(storeFile);
        s.onCleanup(() => checkStore.close());
        s.onCleanup(() => store.close());

        const google = fakeGoogle({ emptyWaitMs: 10 });
        const inboxSub = `inbox-${idText(A.id)}`;
        const dirSub = `dir-${idText(A.id)}`;
        google.addSubscription(inboxSub);
        google.addSubscription(dirSub);
        const pubsub = google.client('mailroom-miss');
        const errors = [];

        const m = startMailroom({
          store,
          identity: A,
          project: PROJECT,
          address: ADDRESS_A,
          account: ACCOUNT_A,
          pubsub,
          tokens: TOKENS,
          inboxSubscription: inboxSub,
          directorySubscription: dirSub,
          topics: topicsReader(s.dir, initial),
          certs,
          clock: () => NOW,
          onError: (e) => errors.push(e),
          ...FAST,
        });
        s.onCleanup(() => clock.finish(m.stop(), 'mailroom stop', 5000));

        await clock.until(
          () => m.state === 'active' && pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length === 1,
          'initial card published',
        );

        writeConfig(s.dir, { ...initial, ...patch });

        await clock.until(() => m.state === 'standby' && errors.length > 0, `${label}: mailroom standby + onError`);
        await clock.until(() => leaseHolder(checkStore) === null, `${label}: lease released`);
        const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
        assert.ok(cfgErr, `${label}: expected HEYFLEET_CONFIG_CHANGED`);
        assertRestartMessage(cfgErr.message, { what: label, app: 'Codex', causePattern });
      });
    }
  });

  test('startMailroom: changing machine in config.json stops mailroom on next loop tick even without kick or new stored card', T, async (t) => {
    const s = scratch(t, 'issue142-mr-tick-');
    const clock = heldClock(t, NOW);
    const initial = writeConfig(s.dir, baseConfig());
    const storeFile = path.join(s.dir, 'store.db');
    const store = openStore(storeFile);
    const checkStore = openStore(storeFile);
    s.onCleanup(() => checkStore.close());
    s.onCleanup(() => store.close());

    const google = fakeGoogle({ emptyWaitMs: 10 });
    const inboxSub = `inbox-${idText(A.id)}`;
    const dirSub = `dir-${idText(A.id)}`;
    google.addSubscription(inboxSub);
    google.addSubscription(dirSub);
    const pubsub = google.client('mailroom-tick');
    const errors = [];

    const m = startMailroom({
      store,
      identity: A,
      project: PROJECT,
      address: ADDRESS_A,
      account: ACCOUNT_A,
      pubsub,
      tokens: TOKENS,
      inboxSubscription: inboxSub,
      directorySubscription: dirSub,
      topics: topicsReader(s.dir, initial),
      certs,
      clock: () => NOW,
      onError: (e) => errors.push(e),
      ...FAST,
    });
    s.onCleanup(() => clock.finish(m.stop(), 'mailroom stop', 5000));

    await clock.until(
      () => m.state === 'active' && pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length === 1,
      'initial card published',
    );

    // Change config.json only (no kick, no new stored card)
    writeConfig(s.dir, { ...initial, machine: 'mac-b' });

    await clock.until(() => m.state === 'standby' && errors.length > 0, 'mailroom to enter standby on loop tick');
    await clock.until(() => leaseHolder(checkStore) === null, 'mailroom to release lease');

    const callsAfterStop = pubsub.calls.length;
    const configReads = countReads(t, path.join(s.dir, 'config.json'));
    await clock.advance(200);
    assert.ok(configReads() >= 3, `standby rounds ran (config.json read ${configReads()} times)`);
    assert.equal(pubsub.calls.length, callsAfterStop, 'no further Pub/Sub calls after entering standby');
    assert.deepEqual(
      pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).map((p) => readCard(p.messages[0]).address),
      [ADDRESS_A],
      'no second card published with old address',
    );
    const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
    assert.ok(cfgErr, `expected HEYFLEET_CONFIG_CHANGED in onError, got: ${JSON.stringify(errors.map((e) => e?.message))}`);
    assertRestartMessage(cfgErr.message, { what: 'mailroom loop tick onError', app: 'Codex', causePattern: /address|machine/i });
  });

  test('startMailroom: harmless config variations keep mailroom active, lease held, and zero errors', T, async (t) => {
    for (const [label, startCfg, updatedCfg] of [
      [
        'case and surrounding spaces in person/machine',
        baseConfig({ person: 'owner', machine: 'mac-a' }),
        baseConfig({ person: '  Owner  ', machine: ' MAC-A ' }),
      ],
      [
        'repeat write with same person/machine and fallback change',
        baseConfig(),
        baseConfig({ fallback: 'ops' }),
      ],
    ]) {
      await t.test(label, async (st) => {
        const s = scratch(st, 'issue142-mr-ok-');
        const clock = heldClock(st, NOW);
        const initial = writeConfig(s.dir, startCfg);
        const store = openStore(path.join(s.dir, 'store.db'));
        s.onCleanup(() => store.close());

        const google = fakeGoogle({ emptyWaitMs: 10 });
        const inboxSub = `inbox-${idText(A.id)}`;
        const dirSub = `dir-${idText(A.id)}`;
        google.addSubscription(inboxSub);
        google.addSubscription(dirSub);
        const pubsub = google.client('mailroom-ok');
        const errors = [];

        const m = startMailroom({
          store,
          identity: A,
          project: PROJECT,
          address: ADDRESS_A,
          account: ACCOUNT_A,
          pubsub,
          tokens: TOKENS,
          inboxSubscription: inboxSub,
          directorySubscription: dirSub,
          topics: topicsReader(s.dir, initial),
          certs,
          clock: () => NOW,
          onError: (e) => errors.push(e),
          ...FAST,
        });
        s.onCleanup(() => clock.finish(m.stop(), 'mailroom stop', 5000));

        await clock.until(() => m.state === 'active' && pubsub.publishes.length === 1, 'mailroom active');
        const pullsBefore = pubsub.pulls;
        writeConfig(s.dir, updatedCfg);
        m.kick();

        await clock.until(() => pubsub.pulls > pullsBefore + 2, 'mailroom continues pulling after harmless config change');
        assert.equal(m.state, 'active');
        assert.notEqual(leaseHolder(store), null, 'lease stays held');
        assert.deepEqual(errors, [], `expected no errors, got ${JSON.stringify(errors.map((e) => e?.message))}`);
      });
    }
  });
});

// ============================================================ 3. core/tools.js createTools with checkConfig

describe('core/tools.js createTools refuses whoami and send when checkConfig fails', () => {
  // With no mailroom a send gives up at once (submitTimeoutMs 0): the row
  // stays queued and nothing is waited for.
  function toolsCtx(t, { startCfg = baseConfig(), address = ADDRESS_A, useCheckConfig = true, submitTimeoutMs = 0 } = {}) {
    const ctx = setupStore(t, { prefix: 'issue142-tools-', acquire: false });
    const initial = writeConfig(ctx.s.dir, startCfg);
    befriendOn(ctx.store, A, B);
    const kicks = [];
    const checkConfig = useCheckConfig ? topicsReader(ctx.s.dir, initial) : undefined;
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address,
      account: ACCOUNT_A,
      robot: startCfg.robot ?? null,
      submitTimeoutMs,
      pollMs: 10,
      kick: () => kicks.push(Date.now()),
      clock: () => NOW,
      ...(checkConfig ? { checkConfig } : {}),
    });
    return { ...ctx, dir: ctx.s.dir, initial, tools, kicks };
  }

  test('whoami and send (identified, temporary, and retry) refuse after machine/person change (including missing <-> present) or project/account/robot change', T, async (t) => {
    const cases = [
      ['machine change', {}, { machine: 'mac-b' }, /address|machine/i],
      ['person change', {}, { person: 'alice' }, /address|person/i],
      ['machine removed', {}, { machine: undefined }, /address|machine/i],
      ['person removed', {}, { person: undefined }, /address|person/i],
      ['machine added where missing before', { machine: undefined }, { machine: 'mac-a' }, /address|machine/i],
      ['person added where missing before', { person: undefined }, { person: 'owner' }, /address|person/i],
      ['project change', {}, { project: 'other-project' }, /project/i],
      ['account change', {}, { account: OTHER }, /account/i],
      ['robot change', {}, { robot: ROBOT_B }, /robot/i],
    ];

    for (const [label, startOver, patch, causePattern] of cases) {
      await t.test(label, async (st) => {
        const ctx = toolsCtx(st, { startCfg: baseConfig(startOver) });
        // Set up C1 as kq/home and enqueue one pending send BEFORE config changes so retry targets a real messageId.
        const initWho = await ctx.tools.whoami({ name: 'kq' }, { chat: C1 });
        assert.equal(initWho.status, 'set');
        assert.equal(initWho.address, `${ADDRESS_A}/kq/home`);

        const priorSend = await ctx.tools.send({ to: 'owner/mac-b/codex/kq', body: 'before change' }, { chat: C1 });
        assert.equal(priorSend.status, 'unknown', 'baseline send queued before change');
        const existingMessageId = priorSend.messageId;
        const rowsBefore = noticeRows(ctx.store).length;
        const kicksBefore = ctx.kicks.length;

        // Apply config change
        writeConfig(ctx.dir, { ...ctx.initial, ...patch });

        // 1) whoami without args on identified chat C1
        const w1 = await ctx.tools.whoami({}, { chat: C1 });
        assert.equal(w1.status, 'refused');
        assert.deepEqual(w1.identity, { bot: 'kq', name: 'home' });
        assert.equal('address' in w1, false, 'must not return address property');
        assert.ok(w1.text.startsWith('refused: '), `expected refused: prefix, got: ${w1.text}`);
        assertRestartMessage(w1.text, { what: `${label} whoami(C1, {})`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });

        // 2) whoami with { name } on unidentified chat C2 -> refused and sets nothing in chats
        const w2 = await ctx.tools.whoami({ name: 'ops' }, { chat: C2 });
        assert.equal(w2.status, 'refused');
        assert.equal(w2.identity, null);
        assert.equal('address' in w2, false);
        assert.ok(w2.text.startsWith('refused: '), w2.text);
        assertRestartMessage(w2.text, { what: `${label} whoami(C2, {name})`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });
        assert.equal(chatIdentity(ctx.store, C2), null, 'must not write chat identity on refusal');
        assert.deepEqual(chatIdentity(ctx.store, C1), { bot: 'kq', name: 'home' }, 'existing chat identity untouched');

        // 3) whoami without args on unidentified chat C2
        const w3 = await ctx.tools.whoami({}, { chat: C2 });
        assert.equal(w3.status, 'refused');
        assert.equal(w3.identity, null);
        assert.equal('address' in w3, false);
        assert.ok(w3.text.startsWith('refused: '), w3.text);
        assertRestartMessage(w3.text, { what: `${label} whoami(C2, {})`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });

        // 4) send from identified chat C1 (no reply_to)
        const s1 = await ctx.tools.send({ to: 'owner/mac-b/codex/kq', body: 'blocked 1' }, { chat: C1 });
        assert.equal(s1.status, 'not-sent');
        assert.equal(s1.messageId, null);
        assert.ok(typeof s1.reason === 'string' && s1.reason.length > 0);
        assert.ok(s1.text.startsWith('not sent: '), s1.text);
        assertRestartMessage(s1.text, { what: `${label} send(identified)`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });

        // 5) send from temporary chat with from and reply_to
        const s2 = await ctx.tools.send(
          { from: 'kq', reply_to: `${ADDRESS_A}/kq/home`, to: 'owner/mac-b/codex/kq', body: 'blocked 2' },
          { chat: null },
        );
        assert.equal(s2.status, 'not-sent');
        assert.equal(s2.messageId, null);
        assert.ok(s2.text.startsWith('not sent: '), s2.text);
        assertRestartMessage(s2.text, { what: `${label} send(temp)`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });

        // 6) send with retry of an existing messageId
        const s3 = await ctx.tools.send({ retry: existingMessageId }, { chat: C1 });
        assert.equal(s3.status, 'not-sent');
        assert.equal(s3.messageId, null);
        assert.ok(s3.text.startsWith('not sent: '), s3.text);
        assertRestartMessage(s3.text, { what: `${label} send(retry)`, app: 'Codex', causePattern, forbidden: [ADDRESS_A] });

        assert.equal(noticeRows(ctx.store).length, rowsBefore, 'no new outbox row enqueued');
        assert.equal(ctx.kicks.length, kicksBefore, 'kick was never called after config change');
      });
    }
  });

  test('unreadable or invalid config.json causes whoami and send to refuse cleanly without quoting raw file contents', T, async (t) => {
    for (const [label, corrupt] of [
      ['corrupt JSON', (dir) => fs.writeFileSync(path.join(dir, 'config.json'), `{ not json "${RAW_SECRET_MARKER}"`, { mode: 0o600 })],
      ['deleted config.json', (dir) => fs.unlinkSync(path.join(dir, 'config.json'))],
      ['colliding topics', (dir) => writeConfig(dir, baseConfig({ messagesTopic: 'same-topic', directoryTopic: 'same-topic' }))],
    ]) {
      await t.test(label, async (st) => {
        const ctx = toolsCtx(st);
        assert.equal(setChat(ctx.store, { chat: C1, bot: 'kq', name: 'home', now: NOW }).status, 'set');
        corrupt(ctx.dir);

        const assertDamaged = (text, who) => {
          assert.match(text, /\bconfig\.json\b/i, `${label} ${who}: ${text}`);
          assert.match(text, /\b(?:could not be read|unreadable|invalid)\b/i, `${label} ${who}: ${text}`);
          assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, `${label} ${who}: ${text}`);
          assert.match(text, /\bquit Codex and open it again\b/i, `${label} ${who}: ${text}`);
          assert.doesNotMatch(text, FORBIDDEN_CLI, `${label} ${who}: ${text}`);
          assert.ok(!text.includes(ADDRESS_A), `${label} ${who}: ${text}`);
          assert.ok(!text.includes(RAW_SECRET_MARKER), `${label} ${who}: ${text}`);
        };

        const w1 = await ctx.tools.whoami({}, { chat: C1 });
        assert.equal(w1.status, 'refused');
        assert.equal('address' in w1, false);
        assert.ok(w1.text.startsWith('refused: '), w1.text);
        assertDamaged(w1.text, 'whoami');

        const w2 = await ctx.tools.whoami({ name: 'ops' }, { chat: C2 });
        assert.equal(w2.status, 'refused');
        assert.equal(chatIdentity(ctx.store, C2), null);
        assertDamaged(w2.text, 'whoami(name)');

        const s1 = await ctx.tools.send({ to: 'owner/mac-b/codex/kq', body: 'blocked' }, { chat: C1 });
        assert.equal(s1.status, 'not-sent');
        assert.equal(s1.messageId, null);
        assert.ok(s1.text.startsWith('not sent: '), s1.text);
        assertDamaged(s1.text, 'send');
        assert.equal(noticeRows(ctx.store).length, 0);
        assert.equal(ctx.kicks.length, 0);

        const panel = await ctx.tools.panel_state();
        assert.equal(panel.structuredContent.connected, false);
        assert.equal(panel.structuredContent.address, null);
        assertDamaged(panel.structuredContent.problem, 'panel_state');
      });
    }
  });

  test('harmless config variations and omitted checkConfig keep whoami and send working', T, async (t) => {
    // The fake mailroom's interval and the send's wait both run on the held
    // clock, so submitTimeoutMs is time that only this test moves.
    const ctx = toolsCtx(t, { submitTimeoutMs: 2000 });
    const noCheck = toolsCtx(t, { useCheckConfig: false, submitTimeoutMs: 2000 });
    const clock = heldClock(t, NOW);
    const publish = async (row) => ({ status: 'published', messageId: row.payload.messageId });
    fakeHolder(ctx.s, ctx.store, publish);
    fakeHolder(noCheck.s, noCheck.store, publish);
    const send = (tools, body) =>
      clock.finish(tools.send({ to: 'owner/mac-b/codex/kq', body }, { chat: C1 }), `send "${body}"`, 5000);

    // Harmless variations with checkConfig

    for (const patch of [
      { person: 'Owner', machine: '  MAC-A  ' },
      { person: 'owner', machine: 'mac-a', fallback: 'ops' },
    ]) {
      writeConfig(ctx.dir, { ...ctx.initial, ...patch });
      const w = await ctx.tools.whoami({ name: 'kq' }, { chat: C1 });
      assert.ok(w.status === 'set' || w.status === 'same', w.text);
      assert.equal(w.address, `${ADDRESS_A}/kq/home`);
      const s = await send(ctx.tools, 'still works');
      assert.equal(s.status, 'published', s.text);
    }

    // Omitting checkConfig leaves behaviour unchanged even if config.json changes
    writeConfig(noCheck.dir, { ...noCheck.initial, machine: 'mac-z' });
    assert.equal((await noCheck.tools.whoami({ name: 'kq' }, { chat: C1 })).status, 'set');
    assert.equal((await send(noCheck.tools, 'no checkConfig')).status, 'published');
  });
});

// ============================================================ 4. core/setup.js & core/cli.js

describe('setup and CLI restart note on address change', { skip: SKIP }, () => {
  // setup runs the fake gcloud and node under deadlines of real time, which a
  // loaded machine can pass. These cases are not about a deadline: switch it off.
  // A child that hangs is then stopped by its case's safety bound (T), and killed
  // when the cases are done, or it would keep the run from ending.
  const children = new Set();
  const nodeVersions = new Map();
  let realExecFile = null;
  const track = (child) => {
    if (child && typeof child.once === 'function') {
      children.add(child);
      child.once('exit', () => children.delete(child));
    }
    return child;
  };
  const trackPromise = (promise) => {
    track(promise?.child);
    return promise;
  };
  const lookupNodeVersion = (file, args, options) => {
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
    const entry = nodeVersions.get(path.resolve(base, file));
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
  before(() => {
    realExecFile = childProcess.execFile;
    const realCustom = realExecFile[util.promisify.custom];
    function wrappedExecFile(file, args, options, callback) {
      if (typeof args === 'function') {
        return track(realExecFile.call(this, file, [], { timeout: 0 }, args));
      }
      if (typeof options === 'function') {
        if (Array.isArray(args)) {
          const version = lookupNodeVersion(file, args, undefined);
          if (version !== undefined) {
            process.nextTick(options, null, `${version}\n`, '');
            return undefined;
          }
          return track(realExecFile.call(this, file, args, { timeout: 0 }, options));
        }
        return track(realExecFile.call(this, file, [], { ...args, timeout: 0 }, options));
      }
      const version = lookupNodeVersion(file, args, options);
      if (version !== undefined && typeof callback === 'function') {
        process.nextTick(callback, null, `${version}\n`, '');
        return undefined;
      }
      if (!Array.isArray(args) && options === undefined && callback === undefined) {
        if (args === undefined || args === null || typeof args === 'object') {
          return track(realExecFile.call(this, file, [], { ...args, timeout: 0 }));
        }
        return track(Reflect.apply(realExecFile, this, arguments));
      }
      return track(realExecFile.call(this, file, args, { ...options, timeout: 0 }, callback));
    }
    if (typeof realCustom === 'function') {
      wrappedExecFile[util.promisify.custom] = function (file, args, options) {
        if (Array.isArray(args)) {
          const version = lookupNodeVersion(file, args, options);
          if (version !== undefined) {
            return new Promise((resolve) => {
              process.nextTick(resolve, { stdout: `${version}\n`, stderr: '' });
            });
          }
          return trackPromise(realCustom.call(this, file, args, { ...options, timeout: 0 }));
        }
        if (args === undefined || args === null || typeof args === 'object') {
          return trackPromise(realCustom.call(this, file, [], { ...args, timeout: 0 }));
        }
        return trackPromise(Reflect.apply(realCustom, this, arguments));
      };
    }
    childProcess.execFile = wrappedExecFile;
    syncBuiltinESMExports();
  });
  after(() => {
    if (realExecFile) childProcess.execFile = realExecFile;
    nodeVersions.clear();
    syncBuiltinESMExports();
    for (const child of children) child.kill('SIGKILL');
  });

  async function cli(w, argv, extra = {}) {
    const stdout = sink();
    const stderr = sink();
    const code = await cliMain(argv, { stdout, stderr, ...w.deps(extra) });
    return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
  }

  test('changing --machine, --person, both, or filling in missing person/machine on an existing setup returns one restart note naming the app and CLI prints note: on stdout', async (t) => {
    const cases = [
      ['--machine changed', { machine: 'mac-b' }, ['--machine', 'mac-b'], 'owner/mac-b/codex'],
      ['--person changed', { person: 'alice' }, ['--person', 'alice'], 'alice/mac-mini/codex'],
      ['both --person and --machine changed', { person: 'alice', machine: 'mac-b' }, ['--person', 'alice', '--machine', 'mac-b'], 'alice/mac-b/codex'],
    ];

    for (const [label, opts, flags, expectedAddress] of cases) {
      await t.test(`setup(): ${label}`, T, async (st) => {
        const w = world(st);
        const first = await setup({ harness: 'codex', ...w.deps() });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        assert.deepEqual(first.notes, [], 'fresh setup emits no restart note');

        const second = await setup({ harness: 'codex', ...w.deps(), ...opts });
        assert.equal(second.ok, true, JSON.stringify(second.problems));
        assert.equal(second.address, expectedAddress);
        assert.equal(second.notes.length, 1, `expected 1 restart note, got ${JSON.stringify(second.notes)}`);
        assertRestartNote(second.notes[0], { what: label, app: 'Codex', expectedAddress });
        assertNoSecrets(deepText(second), label);
      });

      await t.test(`CLI: ${label}`, T, async (st) => {
        const w = world(st);
        const first = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'main']);
        assert.equal(first.code, 0, first.err);
        assert.deepEqual(first.outLines.filter((l) => l.startsWith('note: ')), []);

        const second = await cli(w, ['setup', '--harness', 'codex', ...flags]);
        assert.equal(second.code, 0, second.err);
        assert.equal(second.err, '');
        const noteLines = second.outLines.filter((l) => l.startsWith('note: '));
        assert.equal(noteLines.length, 1, `expected 1 note: line on stdout, got:\n${second.out}`);
        assertRestartNote(noteLines[0].slice('note: '.length), { what: `CLI ${label}`, app: 'Codex', expectedAddress });
        assertNoSecrets(second.out + second.err, `CLI ${label}`);
      });
    }

    // An existing config.json omitting person or machine (or both) counts as a change when setup fills it in
    for (const [label, omitKeys] of [
      ['existing config omitting person filled in', ['person']],
      ['existing config omitting machine filled in', ['machine']],
      ['existing config omitting both person and machine filled in', ['person', 'machine']],
    ]) {
      await t.test(label, T, async (st) => {
        const w = world(st);
        assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);
        const cfgFile = path.join(w.dir('codex'), 'config.json');
        const stripped = readJson(cfgFile);
        for (const k of omitKeys) delete stripped[k];
        fs.writeFileSync(cfgFile, `${JSON.stringify(stripped, null, 2)}\n`, { mode: 0o600 });

        const r = await setup({ harness: 'codex', ...w.deps(), person: 'owner', machine: 'mac-mini' });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(r.notes.length, 1, `${label}: expected 1 restart note, got ${JSON.stringify(r.notes)}`);
        assertRestartNote(r.notes[0], { what: label, app: 'Codex', expectedAddress: 'owner/mac-mini/codex' });
      });
    }

    // All five harnesses name their own app in setup's restart note
    for (const [harness, app] of Object.entries(APP_BY_HARNESS)) {
      await t.test(`app name for harness=${harness} (${app})`, T, async (st) => {
        const w = world(st);
        const node26 = w.fakeNode('node26', 'v26.11.1');
        const node26File = path.resolve(node26, 'node');
        nodeVersions.set(node26File, { version: 'v26.11.1', content: Buffer.from('#!/bin/sh\necho v26.11.1\n') });
        st.after(() => nodeVersions.delete(node26File));
        const envWithNode = { ...w.env, PATH: `${w.bin}:${node26}` };
        const first = await setup({ harness, ...w.deps({ env: envWithNode }) });
        assert.equal(first.ok, true, JSON.stringify(first.problems));
        assert.deepEqual(first.notes, []);

        const second = await setup({ harness, ...w.deps({ env: envWithNode }), machine: 'mac-b' });
        assert.equal(second.ok, true, JSON.stringify(second.problems));
        assert.equal(second.notes.length, 1, `harness=${harness}: expected 1 restart note, got ${JSON.stringify(second.notes)}`);
        assertRestartNote(second.notes[0], {
          what: `setup(${harness})`,
          app,
          expectedAddress: `owner/mac-b/${harness}`,
        });
      });
    }
  });

  test('no restart note on fresh setup, interrupted setup without config.json, Phase 1 failure, repeat same names, or non-address changes', async (t) => {
    await t.test('interrupted setup (identity.json exists, no config.json yet)', T, async (st) => {
      const w = world(st);
      loadOrCreateIdentity(w.dir('codex'));
      assert.equal(fs.existsSync(path.join(w.dir('codex'), 'config.json')), false);
      const r = await setup({ harness: 'codex', ...w.deps(), machine: 'mac-b' });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.deepEqual(r.notes, []);
    });

    await t.test('Phase 1 failure (missing topic 404 or invalid project) while changing --machine/--person emits no restart note', T, async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);

      // Missing topic 404
      w.google.missingTopic('messages');
      const r404 = await setup({ harness: 'codex', ...w.deps(), machine: 'mac-b' });
      assert.equal(r404.ok, false);
      assert.deepEqual(r404.notes, []);
      const cli404 = await cli(w, ['setup', '--harness', 'codex', '--machine', 'mac-b']);
      assert.equal(cli404.code, 1);
      assert.deepEqual(cli404.errLines.filter((l) => l.startsWith('note: ')), []);
      w.google.addTopic('messages');

      // Invalid topic in Phase 1
      const rBad = await setup({ harness: 'codex', ...w.deps(), person: 'alice', messagesTopic: 'bad topic' });
      assert.equal(rBad.ok, false);
      assert.deepEqual(rBad.notes, []);
    });

    await t.test('repeat setup with same person and machine (exact and case/whitespace equivalence in prior config.json)', T, async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);

      // Exact repeat
      const same = await setup({ harness: 'codex', ...w.deps(), person: 'owner', machine: 'mac-mini' });
      assert.equal(same.ok, true, JSON.stringify(same.problems));
      assert.deepEqual(same.notes, []);

      // Prior config.json has uppercase/spaces; rerun resolves to same normalized values
      const cfgFile = path.join(w.dir('codex'), 'config.json');
      fs.writeFileSync(cfgFile, `${JSON.stringify({ ...readJson(cfgFile), person: '  Owner ', machine: ' MAC-MINI ' }, null, 2)}\n`, { mode: 0o600 });
      const equiv = await setup({ harness: 'codex', ...w.deps(), person: 'owner', machine: 'mac-mini' });
      assert.equal(equiv.ok, true, JSON.stringify(equiv.problems));
      assert.deepEqual(equiv.notes, []);
    });

    await t.test('changing only project, fallback, robot, or topics keeps person/machine unchanged and emits no restart note', T, async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);

      const rFallback = await setup({ harness: 'codex', ...w.deps(), fallback: 'ops' });
      assert.equal(rFallback.ok, true, JSON.stringify(rFallback.problems));
      assert.deepEqual(rFallback.notes, []);

      const rProject = await setup({ harness: 'codex', ...w.deps(), project: 'proj-b' });
      assert.equal(rProject.ok, true, JSON.stringify(rProject.problems));
      assert.deepEqual(rProject.notes, []);

      const rRobot = await setup({ harness: 'codex', ...w.deps(), project: 'proj-b', robot: ROBOT });
      assert.equal(rRobot.ok, true, JSON.stringify(rRobot.problems));
      assert.deepEqual(rRobot.notes, []);
    });
  });

  test('the note on an unchecked topic (HTTP 403) works alongside the address-change restart note in the same run', T, async (t) => {
    const w = world(t);
    assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);

    w.google.fail('getTopic', { prefix: 'messages', code: 'PERMISSION_DENIED' });
    const res = await cli(w, ['setup', '--harness', 'codex', '--machine', 'mac-b']);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.err, '');

    const noteLines = res.outLines.filter((l) => l.startsWith('note: ')).map((l) => l.slice('note: '.length));
    assert.equal(noteLines.length, 2, `expected 2 note lines (403 + restart), got:\n${res.out}`);
    const permNote = noteLines.find((n) => /pubsub\.topics\.get|permission denied/i.test(n));
    const restartNote = noteLines.find((n) => /quit Codex and open it again/i.test(n));
    assert.ok(permNote && permNote.includes('messages'), `missing 403 unchecked-topic note: ${JSON.stringify(noteLines)}`);
    assert.ok(restartNote, `missing address-change restart note: ${JSON.stringify(noteLines)}`);
    assertRestartNote(restartNote, { what: 'combined 403 + address change', app: 'Codex', expectedAddress: 'owner/mac-b/codex' });
    assert.ok(!permNote.includes(OWNER), '403 note must not contain owner account');
    assertNoSecrets(res.out, 'combined CLI output');
  });

  test('Phase 2 failure after writing config.json still emits the restart note on stderr in CLI', T, async (t) => {
    const w = world(t);
    assert.equal((await setup({ harness: 'codex', ...w.deps() })).ok, true);

    w.google.fail('publish', { code: 'UNAVAILABLE' });
    const res = await cli(w, ['setup', '--harness', 'codex', '--machine', 'mac-b']);
    assert.equal(res.code, 1);
    const noteLines = res.errLines.filter((l) => l.startsWith('note: ')).map((l) => l.slice('note: '.length));
    assert.equal(noteLines.length, 1, `expected 1 restart note on stderr after Phase 2 config write, got:\n${res.err}`);
    assertRestartNote(noteLines[0], { what: 'Phase 2 failure after config write', app: 'Codex', expectedAddress: 'owner/mac-b/codex' });
    assertNoSecrets(res.out + res.err, 'Phase 2 failure output');
  });

  // Two concurrent setups on an already-set-up identity
  test('concurrent setups: restart note is emitted only when this run actually replaced config.json with another address', T, async (t) => {
    // Helper that pauses Setup 1 on its first Phase 1 getTopic call until released.
    function pausedMakePubSub(baseMakePubSub) {
      const enteredPhase1 = deferred();
      const releasePhase1 = deferred();
      let pausedOnce = false;
      const makePubSub = (args) => {
        const inner = baseMakePubSub(args);
        return {
          ...inner,
          async getTopic(name) {
            if (!pausedOnce) {
              pausedOnce = true;
              enteredPhase1.resolve();
              await releasePhase1.promise;
            }
            return inner.getTopic(name);
          },
        };
      };
      return { makePubSub, enteredPhase1: enteredPhase1.promise, releasePhase1: releasePhase1.resolve };
    }
    // Setup 1 has either paused, or ended without ever reaching that call.
    const assertPaused = async (gate, p1) => {
      const ended = p1.then(() => false, () => false);
      assert.ok(await Promise.race([gate.enteredPhase1.then(() => true), ended]), 'Setup 1 paused in Phase 1');
    };

    await t.test('(a) both want machine mac-b: Setup 2 writes config and emits note; Setup 1 sees config matches, does not rewrite, emits no note', async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps(), machine: 'mac-a' })).ok, true);

      const gate = pausedMakePubSub(w.google.makePubSub);
      const p1 = setup({ harness: 'codex', ...w.deps({ makePubSub: gate.makePubSub }), machine: 'mac-b' });
      let r2;
      let r1;
      try {
        await assertPaused(gate, p1);
        r2 = await setup({ harness: 'codex', ...w.deps(), machine: 'mac-b' });
      } finally {
        gate.releasePhase1();
        r1 = await p1;
      }

      assert.equal(r2.ok, true, JSON.stringify(r2.problems));
      assert.equal(r2.changes.includes('config'), true, 'Setup 2 wrote config.json');
      assert.equal(r2.notes.length, 1, `Setup 2 expected 1 note, got ${JSON.stringify(r2.notes)}`);

      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      assert.equal(r1.changes.includes('config'), false, 'Setup 1 must not rewrite matching config.json');
      assert.deepEqual(r1.notes, [], `Setup 1 must emit no restart note when config already matched, got ${JSON.stringify(r1.notes)}`);
      assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).machine, 'mac-b');
      assertRestartNote(r2.notes[0], { what: 'concurrent (a) Setup 2', app: 'Codex', expectedAddress: 'owner/mac-b/codex' });
    });

    await t.test('(b) Setup 2 writes mac-b (fallback main), Setup 1 writes mac-b + fallback ops: Setup 1 rewrites config for fallback only and emits no note', async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps(), machine: 'mac-a', fallback: 'main' })).ok, true);

      const gate = pausedMakePubSub(w.google.makePubSub);
      const p1 = setup({
        harness: 'codex',
        ...w.deps({ makePubSub: gate.makePubSub }),
        machine: 'mac-b',
        fallback: 'ops',
      });
      let r2;
      let r1;
      try {
        await assertPaused(gate, p1);
        r2 = await setup({ harness: 'codex', ...w.deps(), machine: 'mac-b', fallback: 'main' });
      } finally {
        gate.releasePhase1();
        r1 = await p1;
      }

      assert.equal(r2.ok, true, JSON.stringify(r2.problems));
      assert.equal(r2.changes.includes('config'), true);
      assert.equal(r2.notes.length, 1, `Setup 2 expected 1 note, got ${JSON.stringify(r2.notes)}`);

      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      assert.equal(r1.changes.includes('config'), true, 'Setup 1 rewrote config.json for fallback');
      const finalCfg = readJson(path.join(w.dir('codex'), 'config.json'));
      assert.equal(finalCfg.machine, 'mac-b');
      assert.equal(finalCfg.fallback, 'ops');
      assert.deepEqual(r1.notes, [], `Setup 1 must emit no restart note when on-disk address was already mac-b, got ${JSON.stringify(r1.notes)}`);
      assertRestartNote(r2.notes[0], { what: 'concurrent (b) Setup 2', app: 'Codex', expectedAddress: 'owner/mac-b/codex' });
    });

    await t.test('(c) converse: Setup 1 wants mac-a (same as initial), Setup 2 writes mac-b, then Setup 1 overwrites config back to mac-a and DOES emit note', async (st) => {
      const w = world(st);
      assert.equal((await setup({ harness: 'codex', ...w.deps(), machine: 'mac-a' })).ok, true);

      const gate = pausedMakePubSub(w.google.makePubSub);
      const p1 = setup({ harness: 'codex', ...w.deps({ makePubSub: gate.makePubSub }), machine: 'mac-a' });
      let r2;
      let r1;
      try {
        await assertPaused(gate, p1);
        r2 = await setup({ harness: 'codex', ...w.deps(), machine: 'mac-b' });
      } finally {
        gate.releasePhase1();
        r1 = await p1;
      }

      assert.equal(r2.ok, true, JSON.stringify(r2.problems));
      assert.equal(r2.changes.includes('config'), true);
      assert.equal(r2.notes.length, 1, `Setup 2 expected 1 note, got ${JSON.stringify(r2.notes)}`);

      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      assert.equal(r1.changes.includes('config'), true, 'Setup 1 overwrote config.json back to mac-a');
      assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).machine, 'mac-a');
      assert.equal(r1.notes.length, 1, `Setup 1 replaced mac-b with mac-a and must emit 1 restart note, got ${JSON.stringify(r1.notes)}`);
      assertRestartNote(r2.notes[0], { what: 'concurrent (c) Setup 2', app: 'Codex', expectedAddress: 'owner/mac-b/codex' });
      assertRestartNote(r1.notes[0], { what: 'concurrent (c) Setup 1', app: 'Codex', expectedAddress: 'owner/mac-a/codex' });
    });
  });
});
