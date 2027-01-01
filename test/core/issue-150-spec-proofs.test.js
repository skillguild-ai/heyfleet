// Tests that prove six statements of the specs, one scenario each below.
// Written by another author than the code, with test/core/helpers/*.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { startToolServer } from '../../core/tool-server.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { receiveBatch } from '../../core/receive.js';
import { setup } from '../../core/setup.js';
import { startMailroom } from '../../core/mailroom.js';
import { topicsReader } from '../../core/pubsub.js';
import { Lease } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { getFriend, idText } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import { cardKeys } from '../../core/directory.js';

import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { assertNotSetUp } from './helpers/not-set-up.js';
import { fakeGoogle } from './helpers/google.js';
import {
  setup as setupReceive,
  befriend,
  notice,
  A,
  B,
  C,
  T0,
  NOW,
  HOUR,
  DAY,
  WEEK,
  SUBSCRIPTION,
  ACCOUNT_A,
  ACCOUNT_B,
  ADDRESS,
  certs,
  fakePubSub,
  acks,
  messageRows,
  makeToken,
} from './helpers/messages.js';
import { world, snapshot, SKIP } from './helpers/setup-fakes.js';
import { scratch } from './helpers/procs.js';
import { befriendOn } from './helpers/peers.js';

const FAST_MAILROOM = {
  acquireEveryMs: 40,
  pollMs: 20,
  retryMs: 200,
  minEmptyGapMs: 10,
  takeoverMs: 5000,
  renewMs: 1000,
};

const resultText = (result) => (result?.content ?? []).map((c) => c.text).join('');
const outboxCount = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
const maxAuditSeq = (store) => store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM audit').get().n;
const newInAudits = (store, afterSeq) =>
  store.db
    .prepare(`SELECT * FROM audit WHERE seq > ? AND direction = 'in' ORDER BY seq`)
    .all(afterSeq)
    .map((r) => ({ ...r }));

function writeHarnessSetup(home, harness, overrides = {}) {
  const dir = path.join(home, '.heyfleet', harness);
  fs.mkdirSync(dir, { recursive: true });
  const identity = loadOrCreateIdentity(dir);
  const config = {
    v: 1,
    harness,
    person: 'owner',
    machine: 'mac-a',
    project: 'example-project',
    account: ACCOUNT_A,
    robot: null,
    fallback: 'main',
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const storePath = path.join(dir, 'store.db');
  const store = openStore(storePath);
  return { dir, identity, config, storePath, store };
}

// Moves the test's clock, a small step and a turn of the event loop at a time,
// until done() says yes (2027-01-01). The tool servers and mailrooms here run in
// this process, over a store and a fake Google, and their replies and their
// close need only timers and turns, so what is due has run by the next turn,
// however busy the machine is. One that never gets there fails here, by
// assertion, after a set number of steps.
async function onTheClock(t, done, what, { ms = 5000 } = {}) {
  for (let passed = 0; passed < ms; passed += 10) {
    if (done()) return;
    t.mock.timers.tick(10);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`${what} did not happen in ${ms} ms of the test's clock`);
}

// What `promise` gives, with the clock moved until it does.
async function gives(t, promise, what) {
  let outcome;
  promise.then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
  await onTheClock(t, () => outcome, what);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

// A client whose every reply is waited for on the test's clock: one that never
// comes fails the test by assertion.
function clockedClient(t, input, output) {
  const client = mcpClient(input, output, { timeoutMs: null });
  const { request } = client;
  client.request = (method, params, options) => gives(t, request(method, params, options), `the reply to ${params?.name ?? method}`);
  return client;
}

// The server has stopped its mailroom and closed its store.
const closedOnTheClock = (t, server) => gives(t, server.closed, 'the server closing');

// ---------------------------------------------------------------------------
// Scenario 1: Non-integer lifetime refused before send runs over MCP
// ---------------------------------------------------------------------------

test('non-integer lifetime refused with -32602 before send runs, out-of-range integer returns tool error', { timeout: 20_000 }, async (t) => {
  // The server's and its mailroom's timers are on a clock that only the test moves.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const s = scratch(t, 'issue150-s1-');
  const home = path.join(s.dir, 'home');
  const harness = 'claude-code';
  const { identity, store } = writeHarnessSetup(home, harness);
  s.onCleanup(() => store.close());

  befriendOn(store, identity, B, { now: T0 - DAY });

  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(`inbox-${idText(identity.id)}`);
  google.addSubscription(`dir-${idText(identity.id)}`);

  const { input, output } = mcpStreams();
  const client = clockedClient(t, input, output);
  const server = await startToolServer({
    harness,
    home,
    input,
    output,
    pubsub: google.client('box2'),
    certs,
    mailroom: FAST_MAILROOM,
  });
  // Cleanups run last added first: the server is closed before the test's store
  // is, and before the folder goes, also after a failed check.
  s.onCleanup(() => closedOnTheClock(t, server));

  try {
    await client.initialize();
    const baseArgs = {
      from: 'alpha',
      reply_to: `owner/mac-a/${harness}/alpha`,
      to: `${ADDRESS.get(B)}/main`,
      body: 'lifetime validation check',
    };
    const before = outboxCount(store);

    for (const badLifetime of [1.5, '60']) {
      const reply = await client.request('tools/call', {
        name: 'send',
        arguments: { ...baseArgs, lifetime: badLifetime },
      });
      assert.equal(reply.result, undefined, `lifetime=${JSON.stringify(badLifetime)} must not return a tool result`);
      assert.ok(reply.error, `lifetime=${JSON.stringify(badLifetime)} must return a JSON-RPC error`);
      assert.equal(reply.error.code, -32602, `lifetime=${JSON.stringify(badLifetime)} must return -32602`);
      assert.ok(
        String(reply.error.message).includes('argument lifetime must be of type integer'),
        `expected integer type error for ${JSON.stringify(badLifetime)}, got: ${reply.error.message}`,
      );
      assert.equal(outboxCount(store), before, `no outbox row queued for lifetime=${JSON.stringify(badLifetime)}`);
    }

    for (const outOfRange of [0, 604801]) {
      const reply = await client.request('tools/call', {
        name: 'send',
        arguments: { ...baseArgs, lifetime: outOfRange },
      });
      assert.equal(reply.error, undefined, `lifetime=${outOfRange} must not be a JSON-RPC error`);
      assert.ok(reply.result, `lifetime=${outOfRange} must return a tool result`);
      assert.equal(reply.result.isError, true, `lifetime=${outOfRange} must have isError: true`);
      const text = resultText(reply.result);
      assert.ok(text.includes('not sent'), `expected "not sent" for lifetime=${outOfRange}, got: ${text}`);
      assert.ok(
        text.includes('lifetime must be 1 to 604800 seconds'),
        `expected range message for lifetime=${outOfRange}, got: ${text}`,
      );
      assert.equal(outboxCount(store), before, `no outbox row queued for lifetime=${outOfRange}`);
    }

    assert.deepEqual(client.checkOnlyJsonLines(), []);
  } finally {
    client.end();
  }
});

// ---------------------------------------------------------------------------
// Scenario 2: Arrival check order: lifetime and expiry precede signatures
// ---------------------------------------------------------------------------

test('arrival checks refuse invalid lifetime and expiry before checking Ed25519 signature', { timeout: 20_000 }, async (t) => {
  async function runCase(label, { msgOpts, now, expectedReason, expectedAudit }) {
    const { store, lease } = setupReceive(t, { prefix: 'issue150-s2-' });
    befriend(store, B);
    const beforeAudit = maxAuditSeq(store);
    const msg = notice(msgOpts);
    const ps = fakePubSub();

    const { results, counts } = await receiveBatch({
      lease,
      pubsub: ps,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [msg.pulled],
      now,
      certs,
    });

    assert.equal(results.length, 1, `${label}: one result`);
    assert.equal(results[0].result, 'refused', `${label}: refused`);
    assert.equal(results[0].reason, expectedReason, `${label}: reason should be ${expectedReason}, got ${results[0].reason}`);
    assert.equal(counts.refused, 1, `${label}: counts.refused`);
    assert.equal(messageRows(store).length, 0, `${label}: nothing stored in messages`);
    assert.deepEqual(
      acks(ps).flatMap((a) => a.ackIds),
      [msg.pulled.ackId],
      `${label}: refused message acknowledged`,
    );

    const audits = newInAudits(store, beforeAudit);
    assert.equal(audits.length, 1, `${label}: one incoming audit row`);
    const auditValues = [audits[0].outcome, audits[0].result];
    assert.ok(
      auditValues.includes(expectedAudit),
      `${label}: expected audit "${expectedAudit}", got ${JSON.stringify(audits[0])}`,
    );
    if (expectedReason !== 'signature') {
      assert.ok(
        !auditValues.includes('refused: signature'),
        `${label}: must not audit refused: signature (${JSON.stringify(audits[0])})`,
      );
    }
  }

  // Invalid lifetime > 7 days AND corrupted Ed25519 signature -> refused: lifetime
  await runCase('lifetime over 7 days + bad Ed25519', {
    msgOpts: { n: 1, raw: true, created: T0, expires: T0 + WEEK + 1000, edSigner: C },
    now: NOW,
    expectedReason: 'lifetime',
    expectedAudit: 'refused: lifetime',
  });

  // Invalid lifetime < 1 second (and not yet expired) AND corrupted Ed25519 signature -> refused: lifetime
  await runCase('lifetime under 1 second + bad Ed25519', {
    msgOpts: { n: 2, raw: true, created: T0, expires: T0 + 500, edSigner: C },
    now: T0 + 100,
    expectedReason: 'lifetime',
    expectedAudit: 'refused: lifetime',
  });

  // Expired (now === expires) AND corrupted Ed25519 signature -> refused: expired
  await runCase('expired at exact boundary + bad Ed25519', {
    msgOpts: { n: 3, created: T0, expires: T0 + HOUR, edSigner: C },
    now: T0 + HOUR,
    expectedReason: 'expired',
    expectedAudit: 'refused: expired',
  });

  // Expired (now > expires) AND corrupted Ed25519 signature -> refused: expired
  await runCase('expired past boundary + bad Ed25519', {
    msgOpts: { n: 4, created: T0, expires: T0 + HOUR, edSigner: C },
    now: T0 + HOUR + 5000,
    expectedReason: 'expired',
    expectedAudit: 'refused: expired',
  });

  // Control: valid lifetime and not expired with the exact same corrupted Ed25519 signature -> refused: signature
  await runCase('control valid lifetime and unexpired + bad Ed25519', {
    msgOpts: { n: 5, created: T0, expires: T0 + HOUR, edSigner: C },
    now: NOW,
    expectedReason: 'signature',
    expectedAudit: 'refused: signature',
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: Topic name rule rejects goog in any case in setup
// ---------------------------------------------------------------------------

test('setup rejects messagesTopic or directoryTopic starting with goog in any case with no writes', { skip: SKIP, timeout: 20_000 }, async (t) => {
  const cases = [
    { label: 'messagesTopic uppercase GOOG-msg', opts: { messagesTopic: 'GOOG-msg' } },
    { label: 'directoryTopic mixed Goog_dir', opts: { directoryTopic: 'Goog_dir' } },
    { label: 'messagesTopic mixed gOoG123', opts: { messagesTopic: 'gOoG123' } },
    { label: 'directoryTopic uppercase GOOG', opts: { directoryTopic: 'GOOG' } },
  ];

  for (const { label, opts } of cases) {
    const w = world(t);
    const beforeHome = snapshot(w.home);
    const result = await setup({ harness: 'claude-code', ...w.deps(), ...opts });

    assert.equal(result.ok, false, `${label}: setup must return ok: false`);
    assert.ok(Array.isArray(result.problems) && result.problems.length > 0, `${label}: setup must report problems`);
    const problemText = result.problems.join('\n');
    assert.match(problemText, /goog/i, `${label}: problem must mention the goog rule, got: ${problemText}`);
    assert.match(problemText, /topic/i, `${label}: problem must mention topic, got: ${problemText}`);
    assert.deepEqual(snapshot(w.home), beforeHome, `${label}: must write nothing to home directory`);
    assert.equal(w.google.calls.length, 0, `${label}: must make no Google calls in Phase 1`);
    assert.equal(w.google.subs.size, 0, `${label}: must create no Google subscriptions`);
    assert.equal(w.google.published.length, 0, `${label}: must publish nothing to Google`);
  }
});

// ---------------------------------------------------------------------------
// Scenario 4: Running mailroom stops when config.json changes project/account/robot or becomes unreadable
// ---------------------------------------------------------------------------

test('running mailroom stops, reports error, enters standby, and releases lease on config.json drift or corruption', { timeout: 20_000 }, async (t) => {
  const mutations = [
    {
      name: 'project changed',
      apply: (cfg) => JSON.stringify({ ...cfg, project: 'other-project' }),
    },
    {
      name: 'account changed',
      apply: (cfg) => JSON.stringify({ ...cfg, account: ACCOUNT_B }),
    },
    {
      name: 'robot changed',
      apply: (cfg) => JSON.stringify({ ...cfg, robot: 'robot-b@example-project.iam.gserviceaccount.com' }),
    },
    {
      name: 'corrupt JSON',
      apply: () => '{not valid json',
    },
  ];

  for (const mutation of mutations) {
    await t.test(mutation.name, { timeout: 20_000 }, async (st) => {
      // Every wait of the mailroom and of its lease, and the leases' age, is on
      // a clock that only the test moves.
      st.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
      const s = scratch(st, 'issue150-s4-');
      const dir = path.join(s.dir, 'claude-code');
      fs.mkdirSync(dir, { recursive: true });
      const identity = loadOrCreateIdentity(dir);
      const initialConfig = {
        v: 1,
        harness: 'claude-code',
        person: 'owner',
        machine: 'mac-a',
        project: 'example-project',
        account: ACCOUNT_A,
        robot: null,
        fallback: 'main',
        messagesTopic: 'messages',
        directoryTopic: 'directory',
      };
      const configPath = path.join(dir, 'config.json');
      fs.writeFileSync(configPath, JSON.stringify(initialConfig));

      const storePath = path.join(dir, 'store.db');
      const store = openStore(storePath);
      const otherStore = openStore(storePath);
      s.onCleanup(() => otherStore.close());
      s.onCleanup(() => store.close());

      const google = fakeGoogle({ emptyWaitMs: 10 });
      const inboxSubscription = `inbox-${idText(identity.id)}`;
      const directorySubscription = `dir-${idText(identity.id)}`;
      google.addSubscription(inboxSubscription);
      google.addSubscription(directorySubscription);
      const pubsub = google.client(`mailroom-${mutation.name}`);

      const tokens = {
        async accessToken() {
          throw new Error('no access token in fake mailroom test');
        },
        async idToken({ impersonate, audience }) {
          return makeToken({ aud: audience, email: impersonate, iatMs: Date.now() - 1000, expMs: Date.now() + HOUR });
        },
      };

      const states = [];
      const errors = [];
      const mailroom = startMailroom({
        store,
        identity,
        project: initialConfig.project,
        address: 'owner/mac-a/claude-code',
        account: initialConfig.account,
        robot: initialConfig.robot,
        pubsub,
        tokens,
        inboxSubscription,
        directorySubscription,
        topics: topicsReader(dir, initialConfig),
        certs,
        clock: () => Date.now(),
        onError: (err) => errors.push(err),
        onState: (state) => states.push(state),
        acquireEveryMs: 40,
        pollMs: 20,
        retryMs: 200,
        minEmptyGapMs: 10,
        takeoverMs: 30_000,
        renewMs: 1000,
      });

      const rival = new Lease(otherStore, { holder: 'rival', takeoverMs: 30_000, renewMs: 60_000 });
      s.onCleanup(() => rival.release());

      try {
        await onTheClock(st, () => states.at(-1) === 'active' && pubsub.pulls >= 1, `${mutation.name}: mailroom active and pulling`);
        assert.equal(errors.length, 0, `${mutation.name}: no errors before config mutation`);
        assert.equal(rival.tryAcquire(), false, `${mutation.name}: mailroom holds the lease while active`);

        fs.writeFileSync(configPath, mutation.apply(initialConfig));

        await onTheClock(st, () => errors.length > 0 && states.at(-1) === 'standby', `${mutation.name}: mailroom error and standby`);

        // At most 2 s of the test's clock pass here, far less than takeoverMs:
        // the rival gets the lease only if the mailroom released it.
        await onTheClock(st, () => rival.tryAcquire() === true, `${mutation.name}: rival acquires released lease well before takeoverMs`, { ms: 2000 });
        rival.release();

        const statesAfterStandby = states.length;
        const generationAfterRelease = otherStore.db
          .prepare('SELECT generation FROM lease WHERE one = 1')
          .get().generation;
        const pullsAtStop = pubsub.pulls;
        const publishesAtStop = pubsub.publishes.length;
        const errorsAtStop = errors.length;
        mailroom.kick();
        // Each standby round finds the config still wrong and says so. Ten of
        // them cover more than 250 ms of the test's clock.
        await onTheClock(st, () => errors.length >= errorsAtStop + 10, `${mutation.name}: ten standby rounds`);

        assert.ok(
          !states.slice(statesAfterStandby).includes('active'),
          `${mutation.name}: mailroom must not re-enter active after config drift (states after standby: ${JSON.stringify(states.slice(statesAfterStandby))})`,
        );
        const generationAfterWait = otherStore.db
          .prepare('SELECT generation FROM lease WHERE one = 1')
          .get().generation;
        assert.equal(
          generationAfterWait,
          generationAfterRelease,
          `${mutation.name}: lease generation must not change while stopped`,
        );
        assert.equal(pubsub.pulls, pullsAtStop, `${mutation.name}: mailroom must stop pulling after config drift`);
        assert.equal(pubsub.publishes.length, publishesAtStop, `${mutation.name}: mailroom must stop publishing after config drift`);
        assert.equal(states.at(-1), 'standby', `${mutation.name}: mailroom stays in standby`);
        assert.equal(rival.tryAcquire(), true, `${mutation.name}: stopped mailroom must not re-acquire lease`);
        rival.release();
      } finally {
        // Its loops end their waits only as the clock moves.
        let stopped = false;
        const stop = mailroom.stop().then(() => { stopped = true; });
        await onTheClock(st, () => stopped, `${mutation.name}: mailroom.stop()`);
        await stop;
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Scenario 5: Tool server started before setup answers "not set up" until restarted
// ---------------------------------------------------------------------------

test('tool server started before setup answers "not set up" even after setup runs, until restarted', { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const s = scratch(t, 'issue150-s5-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const harness = 'claude-code';

  const google = fakeGoogle({ emptyWaitMs: 10 });
  const firstStreams = mcpStreams();
  const firstClient = clockedClient(t, firstStreams.input, firstStreams.output);
  const firstServer = await startToolServer({
    harness,
    home,
    input: firstStreams.input,
    output: firstStreams.output,
    pubsub: google.client('before-setup'),
    certs,
    mailroom: FAST_MAILROOM,
  });
  s.onCleanup(() => closedOnTheClock(t, firstServer)); // before the folder goes

  let identity;
  try {
    await firstClient.initialize();

    const calls = [
      ['whoami', {}],
      ['send', { from: 'alpha', reply_to: `owner/mac-a/${harness}/alpha`, to: `${ADDRESS.get(B)}/main`, body: 'hello' }],
      ['inbox', {}],
      ['friends', { action: 'list' }],
    ];
    for (const [name, args] of calls) {
      const res = await firstClient.call(name, args);
      assert.equal(res.isError, true, `${name} before setup must return isError: true`);
      assertNotSetUp(resultText(res), harness, `${name} before setup`);
    }

    // Write setup files while the first tool server is still running.
    const written = writeHarnessSetup(home, harness);
    identity = written.identity;
    written.store.close();
    google.addSubscription(`inbox-${idText(identity.id)}`);
    google.addSubscription(`dir-${idText(identity.id)}`);

    // The already-running server must still report not set up for every tool.
    for (const [name, args] of calls) {
      const stillNotSetUp = await firstClient.call(name, args);
      assert.equal(
        stillNotSetUp.isError,
        true,
        `${name} on still-running server must keep returning isError: true after setup`,
      );
      assertNotSetUp(resultText(stillNotSetUp), harness, `${name} on still-running server`);
    }
  } finally {
    firstClient.end();
  }
  await closedOnTheClock(t, firstServer); // the restart: the first server is gone

  // A new tool server started after setup succeeds and returns the configured address.
  const secondStreams = mcpStreams();
  const secondClient = clockedClient(t, secondStreams.input, secondStreams.output);
  const secondServer = await startToolServer({
    harness,
    home,
    input: secondStreams.input,
    output: secondStreams.output,
    pubsub: google.client('after-setup'),
    certs,
    mailroom: FAST_MAILROOM,
  });
  s.onCleanup(() => closedOnTheClock(t, secondServer)); // before the folder goes

  try {
    await secondClient.initialize();
    const res = await secondClient.call('whoami', {});
    assert.equal(res.isError, false, `restarted server whoami must return isError: false, got: ${JSON.stringify(res)}`);
    const text = resultText(res);
    assert.ok(text.includes(`owner/mac-a/${harness}`), `restarted server whoami must return configured address, got: ${text}`);
  } finally {
    secondClient.end();
  }
});

// ---------------------------------------------------------------------------
// Scenario 6: Calling friends remove a second time answers "removed" again
// ---------------------------------------------------------------------------

test('calling friends remove a second time on an already-removed peer returns "removed" and sets removedAt to the current time', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue150-s6-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());

  let now = T0;
  befriendOn(store, A, B, { now: T0 - DAY });
  assert.equal(getFriend(store, B.id)?.friend, true, 'setup: B starts as a friend of A');

  const tools = createTools({
    store,
    identity: A,
    address: ADDRESS.get(A),
    account: ACCOUNT_A,
    robot: null,
    clock: () => now,
    submitTimeoutMs: 5000,
    pollMs: 10,
  });
  const codeOfB = friendCode({ id: B.id, ...cardKeys(B) });

  const T1 = T0 + 10_000;
  now = T1;
  const first = await tools.friends({ action: 'remove', code: codeOfB });
  assert.equal(first.status, 'removed', `first remove status: ${JSON.stringify(first)}`);
  assert.ok(first.text.startsWith('removed '), `first remove text must start with "removed ": ${first.text}`);
  assert.ok(!first.text.includes('not a friend'), `first remove text must not say "not a friend": ${first.text}`);

  const rowAfterFirst = getFriend(store, B.id);
  assert.equal(rowAfterFirst?.friend, false, 'B is not a friend after first remove');
  assert.equal(rowAfterFirst?.removedAt, T1, 'removedAt equals T1 after first remove');

  const T2 = T1 + 50_000;
  now = T2;
  const second = await tools.friends({ action: 'remove', code: codeOfB });
  assert.equal(second.status, 'removed', `second remove status: ${JSON.stringify(second)}`);
  assert.ok(second.text.startsWith('removed '), `second remove text must start with "removed ": ${second.text}`);
  assert.ok(!second.text.includes('not a friend'), `second remove text must not say "not a friend": ${second.text}`);

  const rowAfterSecond = getFriend(store, B.id);
  assert.equal(rowAfterSecond?.friend, false, 'B stays not a friend after second remove');
  assert.equal(rowAfterSecond?.removedAt, T2, 'removedAt is set to the current time T2 after second remove');
});
