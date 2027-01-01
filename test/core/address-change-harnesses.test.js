// Tests of a changed config.json (person, machine, project, account, robot)
// across all harness tool servers and mailrooms:
//   - core/tool-server.js `startToolServer` (Claude Code, Codex, Copilot)
//   - plugins/antigravity/sidecars/mailroom/main.js `startAntigravityMailroom`
//   - plugins/antigravity/scripts/server.js `startAntigravityToolServer`
//   - plugins/orca/bin/mailroom.js `startOrcaMailroom`
//   - plugins/orca/bin/server.js `startOrcaToolServer`
//
// Requirements covered:
//   1. Running mailrooms (startToolServer, startAntigravityMailroom,
//      startOrcaMailroom) stop publishing (no old-address card when a real card
//      refresh becomes due after config.json changes, without calling kick()),
//      stop Pub/Sub activity, release the lease, enter 'standby', and report/log
//      a plain-words error telling the user to `quit <App> and open it again`
//      (naming Claude, Codex, Orca, Antigravity, or GitHub Copilot; no account
//      email or secret).
//   2. `core/tool-server.js` without a caller `mailroom.onError` writes ONE line
//      to stderr (defaulting to process.stderr) for `HEYFLEET_CONFIG_CHANGED`
//      once per distinct change (not on every standby round; resets on active or
//      new distinct change), and one line for each other new problem.
//   3. Open tool servers (startToolServer, startAntigravityToolServer,
//      startOrcaToolServer) return MCP isError: true on `whoami` and `send`
//      after `person`, `machine` (including missing <-> present), `project`,
//      `account`, or `robot` changes — or when config.json becomes unreadable
//      or invalid — telling the user to `quit <App> and open it again`, without
//      returning/embedding the old address, without writing chat identity,
//      without queueing an outbox row, without publishing to Pub/Sub, and
//      without leaking emails, secrets, or raw config contents.
//   4. Harmless config variations (case/whitespace differences in person or
//      machine, or repeat writes with the same names) do NOT stop running
//      mailrooms or refuse open chats.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer } from '../../core/tool-server.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { startAntigravityMailroom } from '../../plugins/antigravity/sidecars/mailroom/main.js';
import { startOrcaMailroom } from '../../plugins/orca/bin/mailroom.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { openStore } from '../../core/store.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { idText } from '../../core/friends.js';
import { friendCode } from '../../core/friend-code.js';
import {
  CARD_REFRESH_MS,
  makeCard,
  readCard,
  storeCard,
  recordPublishedCard,
  cardKeys,
} from '../../core/directory.js';
import { chatIdentity, issueTicket } from '../../core/chats.js';
import { DIRECTORY_TOPIC } from '../../core/pubsub.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import {
  A,
  B,
  MINUTE,
  ACCOUNT_A,
  certs,
} from './helpers/messages.js';
import { befriendOn, notices as noticeRows } from './helpers/peers.js';
import { sink } from './helpers/setup-fakes.js';
import { APP_LS } from '../plugins/antigravity/helpers.js';
import {
  KQ_ID,
  HELPER_ID,
  HOME_S,
  OWN_S,
  WORKER_S,
  HELPER_S,
  makeBotFolder,
  psOf,
  chatsOf,
  botHome,
  ownChat,
  workerChat,
  fakeOrca,
  orcaStore,
  holdHome,
} from '../plugins/orca/helpers.js';

const T = { timeout: 45_000 };
const PROJECT = 'heyfleet-test';
const OTHER_ACCOUNT = 'other@example.com';
const ROBOT_B = 'mac-b-msg@my-gcp-project.iam.gserviceaccount.com';
const RAW_SECRET_MARKER = 'RAW-HARNESS-SECRET-7777';
const B_KQ = 'owner/mac-b/codex/kq';
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 80, minEmptyGapMs: 10 };
// How long after its start a case's pre-seeded card becomes due. A slow runner
// must start the mailroom and change config.json within this time (on
// 2026-12-23 that took one more than 3 s). Less than the 30 s for which the
// other loops sleep.
const REFRESH_LEAD_MS = 10_000;
// Upper limit for a wait that can last until the card is due.
const REFRESH_WAIT_MS = REFRESH_LEAD_MS + 7000;
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    throw new Error('no live Google token in these tests');
  },
};

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const textOf = (res) => res.content.map((c) => c.text).join('');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

// Tracks which subscriptions have finished at least one pull() call so a test
// can wait until initial inbox + directory pulls settle into minEmptyGapMs.
function trackPulls(pubsub) {
  const completed = new Set();
  const origPull = pubsub.pull.bind(pubsub);
  pubsub.pull = async (sub, opts) => {
    try {
      return await origPull(sub, opts);
    } finally {
      completed.add(sub);
    }
  };
  return completed;
}

function patchConfig(dir, patch) {
  const file = path.join(dir, 'config.json');
  const next = { ...readJson(file), ...patch };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
  }
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function makeHome(s, name, harness, { person = 'owner', machine = 'mac-a', account = ACCOUNT_A, robot = null, omit = [] } = {}) {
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
  };
  for (const k of omit) delete config[k];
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

function makeSignedCard(identity, { address, account = ACCOUNT_A, now = Date.now() + 5000 } = {}) {
  return makeCard({ identity, address, account, now }).card;
}

// Pre-seed store.db with a fresh card whose refresh becomes due in `leadMs`.
function seedExpiringRefreshCard(dir, me, { leadMs = 300, now = Date.now() } = {}) {
  const store = openStore(path.join(dir, 'store.db'));
  try {
    storeCard(store, makeSignedCard(me.identity, { address: me.address, now: now - CARD_REFRESH_MS + leadMs }));
    recordPublishedCard(store, {
      project: PROJECT,
      address: me.address,
      account: me.account,
      code: me.code,
    });
  } finally {
    store.close();
  }
}

function captureStderr(t) {
  const chunks = [];
  const orig = process.stderr.write;
  let restored = false;
  process.stderr.write = function (chunk, ...rest) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  const restore = () => {
    if (!restored) {
      restored = true;
      process.stderr.write = orig;
    }
  };
  t.after(restore);
  return {
    restore,
    get text() {
      return chunks.join('');
    },
    get lines() {
      return chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0);
    },
  };
}

function assertRestartText(text, { what, app, causePattern, oldAddress, extraForbidden = [] }) {
  assert.equal(typeof text, 'string', `${what}: expected string`);
  if (app) {
    const re = new RegExp(`\\bquit ${escapeRe(app)} and open it again\\b`, 'i');
    assert.match(text, re, `${what}: must tell user to "quit ${app} and open it again", got: ${text}`);
    assert.ok(text.includes(app), `${what}: must include exact app name "${app}", got: ${text}`);
  } else {
    assert.match(text, /\bquit .+ and open it again\b/i, `${what}: must tell user to quit and open again, got: ${text}`);
  }
  if (causePattern) {
    assert.match(text, causePattern, `${what}: must name cause (${causePattern}), got: ${text}`);
  }
  const forbidden = [ACCOUNT_A, OTHER_ACCOUNT, ROBOT_B, RAW_SECRET_MARKER, ...extraForbidden];
  if (oldAddress) forbidden.push(oldAddress);
  for (const bad of forbidden) {
    assert.ok(!text.includes(bad), `${what}: must not leak "${bad}", got: ${text}`);
  }
}

// ============================================================ 1. core/tool-server.js (Claude Code, Codex, Copilot)

describe('changed config.json: startToolServer (Claude Code, Codex, Copilot)', () => {
  test('startToolServer: mailroom stops when real card refresh becomes due after machine/person change (no kick), and whoami/send refuse with quit Codex advice', { ...T, concurrency: true }, async (t) => {
    const cases = []; // side by side: each has its own home, store and fake Google
    for (const [label, patch, newAddress, causePattern] of [
      ['machine mac-a -> mac-b', { machine: 'mac-b' }, 'owner/mac-b/codex', /address|machine/i],
      ['person owner -> alice', { person: 'alice' }, 'alice/mac-a/codex', /address|person/i],
    ]) {
      cases.push(t.test(label, async (st) => {
        const s = scratch(st, 'issue142-ts-');
        const me = makeHome(s, 'home', 'codex');
        const t0 = Date.now();
        seedExpiringRefreshCard(me.dir, me, { leadMs: REFRESH_LEAD_MS, now: t0 });

        const google = fakeGoogle({ emptyWaitMs: 10 });
        google.addSubscription(`inbox-${me.id}`);
        google.addSubscription(`dir-${me.id}`);
        const pubsub = google.client('ts-codex');
        const pulled = trackPulls(pubsub);
        const errors = [];
        const { input, output } = mcpStreams();
        const client = mcpClient(input, output, { timeoutMs: 10_000 });

        const server = await startToolServer({
          harness: 'codex',
          home: me.home,
          input,
          output,
          pubsub,
          tokens: TOKENS,
          certs,
          submitTimeoutMs: 300,
          mailroom: { ...FAST, pollMs: 30000, retryMs: 30000, minEmptyGapMs: 30000, onError: (e) => errors.push(e) },
        });
        st.after(async () => {
          client.end();
          await within(server.closed, 5000, 'tool server closed').catch(() => {});
        });

        await client.initialize();
        await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 5000, what: 'tool server mailroom active' });

        const checkStore = openStore(path.join(me.dir, 'store.db'));
        s.onCleanup(() => checkStore.close());
        befriendOn(checkStore, me.identity, B);

        // Baseline: C1 sets identity and performs a send before change (so retry has a real messageId).
        const whoInit = await client.call('whoami', { name: 'kq', chat_ticket: issueTicket(checkStore, { chat: 'chat-1' }) });
        assert.notEqual(whoInit.isError, true, textOf(whoInit));
        assert.ok(textOf(whoInit).includes(`${me.address}/kq/home`));

        const sendInit = await client.call('send', {
          to: B_KQ,
          body: 'before address change',
          chat_ticket: issueTicket(checkStore, { chat: 'chat-1' }),
        });
        assert.notEqual(sendInit.isError, true, textOf(sendInit));
        const initMsgId = noticeRows(checkStore).at(-1).payload.messageId;

        assert.equal(
          pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length,
          0,
          'pre-seeded card still fresh before config change',
        );

        // Wait for initial inbox and directory pulls to complete so pull loops
        // and outbox loop stay asleep for 30 s and the due card refresh itself
        // observes the config change.
        await waitFor(
          () => pulled.has(`inbox-${me.id}`) && pulled.has(`dir-${me.id}`),
          { timeoutMs: 5000, what: 'initial inbox and directory pulls completed' },
        );
        const pullsBeforePatch = pubsub.pulls;

        // Change config.json and store a newer card with the new address — NO server.mailroom.kick()!
        patchConfig(me.dir, patch);
        storeCard(checkStore, makeSignedCard(me.identity, { address: newAddress, now: Date.now() }));
        recordPublishedCard(checkStore, {
          project: PROJECT,
          address: newAddress,
          account: ACCOUNT_A,
          code: me.code,
        });

        // The mailroom stops by itself, and has published no old card once the card is due (REFRESH_LEAD_MS after t0).
        await waitFor(
          () =>
            (server.mailroom.state === 'standby' && errors.length > 0) ||
            pubsub.publishes.some((p) => p.topic === DIRECTORY_TOPIC),
          { timeoutMs: REFRESH_WAIT_MS, what: 'scheduled card refresh tick after config change' },
        );
        const remaining = REFRESH_LEAD_MS + 120 - (Date.now() - t0);
        if (remaining > 0) await sleep(remaining);

        const publishedCards = pubsub.publishes
          .filter((p) => p.topic === DIRECTORY_TOPIC)
          .map((p) => readCard(p.messages[0]).address);
        assert.deepEqual(publishedCards, [], 'must NOT publish any card with the old address');

        assert.equal(server.mailroom.state, 'standby');
        assert.equal(pubsub.pulls, pullsBeforePatch, 'pull loops stayed asleep; scheduled card refresh triggered stop');
        await waitFor(() => leaseHolder(checkStore) === null, {
          timeoutMs: 3000,
          what: 'lease released',
        });

        const callsAfterStop = pubsub.calls.length;
        const rowsBefore = noticeRows(checkStore).length;

        // whoami (no args on identified chat, with name on new chat)
        const w1 = await client.call('whoami', { chat_ticket: issueTicket(checkStore, { chat: 'chat-1' }) });
        assert.equal(w1.isError, true, textOf(w1));
        assertRestartText(textOf(w1), { what: `${label} whoami(chat-1)`, app: 'Codex', causePattern, oldAddress: me.address });

        const w2 = await client.call('whoami', { name: 'ops', chat_ticket: issueTicket(checkStore, { chat: 'chat-2' }) });
        assert.equal(w2.isError, true, textOf(w2));
        assertRestartText(textOf(w2), { what: `${label} whoami(chat-2, name)`, app: 'Codex', causePattern, oldAddress: me.address });
        assert.equal(chatIdentity(checkStore, 'chat-2'), null, 'must not set chat identity');

        // send (identified chat, temp chat with from+reply_to, retry)
        const s1 = await client.call('send', {
          to: B_KQ,
          body: 'blocked identified',
          chat_ticket: issueTicket(checkStore, { chat: 'chat-1' }),
        });
        assert.equal(s1.isError, true, textOf(s1));
        assertRestartText(textOf(s1), { what: `${label} send(identified)`, app: 'Codex', causePattern, oldAddress: me.address });

        const s2 = await client.call('send', {
          from: 'kq',
          reply_to: `${me.address}/kq/home`,
          to: B_KQ,
          body: 'blocked temp',
        });
        assert.equal(s2.isError, true, textOf(s2));
        assertRestartText(textOf(s2), { what: `${label} send(temp)`, app: 'Codex', causePattern, oldAddress: me.address });

        const s3 = await client.call('send', {
          retry: initMsgId,
          chat_ticket: issueTicket(checkStore, { chat: 'chat-1' }),
        });
        assert.equal(s3.isError, true, textOf(s3));
        assertRestartText(textOf(s3), { what: `${label} send(retry)`, app: 'Codex', causePattern, oldAddress: me.address });

        await sleep(200);
        assert.equal(noticeRows(checkStore).length, rowsBefore, 'no outbox row enqueued');
        assert.equal(pubsub.calls.length, callsAfterStop, 'no further Pub/Sub activity');

        const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
        assert.ok(cfgErr, `expected HEYFLEET_CONFIG_CHANGED in onError, got ${JSON.stringify(errors.map((e) => e?.message))}`);
        assertRestartText(cfgErr.message, { what: `${label} onError`, app: 'Codex', causePattern });
      }));
    }
    await Promise.all(cases);
  });

  test('startToolServer: whoami and send refuse with exact app name (Claude / GitHub Copilot) after address/project/account/robot/missing-field/corrupt changes', T, async (t) => {
    for (const [label, harness, app, mutate, causePattern] of [
      ['claude-code project change', 'claude-code', 'Claude', (dir) => patchConfig(dir, { project: 'proj-b' }), /project/i],
      ['claude-code account change', 'claude-code', 'Claude', (dir) => patchConfig(dir, { account: OTHER_ACCOUNT }), /account/i],
      ['claude-code robot change', 'claude-code', 'Claude', (dir) => patchConfig(dir, { robot: ROBOT_B }), /robot/i],
      ['claude-code machine removed', 'claude-code', 'Claude', (dir) => patchConfig(dir, { machine: undefined }), /address|machine/i],
      ['copilot machine change', 'copilot', 'GitHub Copilot', (dir) => patchConfig(dir, { machine: 'mac-b' }), /address|machine/i],
      ['claude-code corrupt config.json', 'claude-code', 'Claude', (dir) => fs.writeFileSync(path.join(dir, 'config.json'), `{ bad "${RAW_SECRET_MARKER}"`, { mode: 0o600 }), null],
    ]) {
      await t.test(label, async (st) => {
        const s = scratch(st, 'issue142-ts-cfg-');
        const me = makeHome(s, 'home', harness);
        const google = fakeGoogle({ emptyWaitMs: 10 });
        google.addSubscription(`inbox-${me.id}`);
        google.addSubscription(`dir-${me.id}`);
        const pubsub = google.client(`ts-${harness}`);
        const { input, output } = mcpStreams();
        const client = mcpClient(input, output, { timeoutMs: 10_000 });

        const server = await startToolServer({
          harness,
          home: me.home,
          input,
          output,
          pubsub,
          tokens: TOKENS,
          certs,
          submitTimeoutMs: 250,
          mailroom: { ...FAST, onError: () => {} },
        });
        st.after(async () => {
          client.end();
          await within(server.closed, 5000, `${harness} server closed`).catch(() => {});
        });

        await client.initialize();
        await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 5000, what: 'active' });

        const checkStore = openStore(path.join(me.dir, 'store.db'));
        s.onCleanup(() => checkStore.close());
        befriendOn(checkStore, me.identity, B);
        await client.call('whoami', { name: 'kq', chat_ticket: issueTicket(checkStore, { chat: 'c1' }) });

        mutate(me.dir);

        const w = await client.call('whoami', { chat_ticket: issueTicket(checkStore, { chat: 'c1' }) });
        assert.equal(w.isError, true, textOf(w));
        assert.ok(!textOf(w).includes(me.address), textOf(w));
        assert.ok(!textOf(w).includes(RAW_SECRET_MARKER), textOf(w));
        if (causePattern) assertRestartText(textOf(w), { what: `${label} whoami`, app, causePattern, oldAddress: me.address });

        const wNew = await client.call('whoami', { name: 'ops', chat_ticket: issueTicket(checkStore, { chat: 'c2' }) });
        assert.equal(wNew.isError, true, textOf(wNew));
        assert.equal(chatIdentity(checkStore, 'c2'), null);

        const sent = await client.call('send', {
          to: B_KQ,
          body: 'blocked',
          chat_ticket: issueTicket(checkStore, { chat: 'c1' }),
        });
        assert.equal(sent.isError, true, textOf(sent));
        assert.ok(!textOf(sent).includes(me.address), textOf(sent));
        assert.ok(!textOf(sent).includes(RAW_SECRET_MARKER), textOf(sent));
        if (causePattern) assertRestartText(textOf(sent), { what: `${label} send`, app, causePattern, oldAddress: me.address });
        assert.equal(noticeRows(checkStore).length, 0);
      });
    }
  });

  test('startToolServer: harmless config variations keep mailroom active and whoami/send working', T, async (t) => {
    const s = scratch(t, 'issue142-ts-ok-');
    const me = makeHome(s, 'home', 'copilot');
    const google = fakeGoogle({ emptyWaitMs: 10 });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const pubsub = google.client('ts-copilot');
    const errors = [];
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });

    const server = await startToolServer({
      harness: 'copilot',
      home: me.home,
      input,
      output,
      pubsub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 3000,
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
    });
    t.after(async () => {
      client.end();
      await within(server.closed, 5000, 'copilot server closed').catch(() => {});
    });

    await client.initialize();
    await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 5000, what: 'copilot active' });

    const checkStore = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => checkStore.close());
    befriendOn(checkStore, me.identity, B);

    patchConfig(me.dir, { person: '  Owner ', machine: ' MAC-A ', fallback: 'ops' });
    server.mailroom.kick();
    await sleep(150);
    assert.equal(server.mailroom.state, 'active');
    assert.deepEqual(errors, []);

    const w = await client.call('whoami', { name: 'kq', chat_ticket: issueTicket(checkStore, { chat: 'c1' }) });
    assert.notEqual(w.isError, true, textOf(w));
    assert.ok(textOf(w).includes(`${me.address}/kq/home`));

    const sent = await client.call('send', {
      to: B_KQ,
      body: 'still works after case/space rewrite',
      chat_ticket: issueTicket(checkStore, { chat: 'c1' }),
    });
    assert.notEqual(sent.isError, true, textOf(sent));
    assert.ok(textOf(sent).startsWith('published'), textOf(sent));
  });

  // Point 2: core/tool-server.js without caller mailroom.onError logs
  // HEYFLEET_CONFIG_CHANGED once per distinct change to stderr, and one line for
  // each other new problem.
  test('startToolServer without mailroom.onError writes HEYFLEET_CONFIG_CHANGED once per change to stderr and one line for another error', T, async (t) => {
    await t.test('Codex default process.stderr: once per change across standby rounds, second distinct change, and restore + change again', async (st) => {
      const s = scratch(st, 'issue142-ts-stderr-codex-');
      const me = makeHome(s, 'home', 'codex');
      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      const pubsub = google.client('ts-stderr-codex');
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 10_000 });
      const errCap = captureStderr(st);

      // No mailroom.onError and no stderr option — real production Codex path.
      const server = await startToolServer({
        harness: 'codex',
        home: me.home,
        input,
        output,
        pubsub,
        tokens: TOKENS,
        certs,
        submitTimeoutMs: 250,
        mailroom: { ...FAST },
      });
      st.after(async () => {
        client.end();
        await within(server.closed, 5000, 'codex stderr server closed').catch(() => {});
      });

      await client.initialize();
      await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 5000, what: 'codex active' });
      assert.deepEqual(errCap.lines, [], 'no stderr output while active');

      // Change 1: mac-a -> mac-b
      patchConfig(me.dir, { machine: 'mac-b' });
      await waitFor(() => server.mailroom.state === 'standby' && errCap.lines.length >= 1, {
        timeoutMs: 3000,
        what: 'standby and first stderr warning line',
      });
      // Wait across several standby acquireEveryMs (30 ms) rounds -> no duplicate line.
      await sleep(250);
      assert.equal(errCap.lines.length, 1, `expected strictly 1 stderr line for first change, got:\n${errCap.text}`);
      assertRestartText(errCap.lines[0], { what: 'codex stderr change 1', app: 'Codex', causePattern: /address|machine/i });

      // Change 2: distinct value while still in standby (mac-b -> mac-c) -> writes 1 more line.
      patchConfig(me.dir, { machine: 'mac-c' });
      await waitFor(() => errCap.lines.length >= 2, {
        timeoutMs: 3000,
        what: 'second stderr warning line for distinct config change',
      });
      await sleep(200);
      assert.equal(errCap.lines.length, 2, `expected strictly 2 stderr lines after second distinct change, got:\n${errCap.text}`);
      assertRestartText(errCap.lines[1], { what: 'codex stderr change 2', app: 'Codex', causePattern: /address|machine/i });

      // Restore mac-a -> becomes active again without writing another line; then change person -> writes 1 more line.
      patchConfig(me.dir, { machine: 'mac-a' });
      await waitFor(() => server.mailroom.state === 'active', {
        timeoutMs: 3000,
        what: 'mailroom becomes active again after restoring config',
      });
      assert.equal(errCap.lines.length, 2, 'restoring config writes no extra stderr line');

      patchConfig(me.dir, { person: 'alice' });
      await waitFor(() => server.mailroom.state === 'standby' && errCap.lines.length >= 3, {
        timeoutMs: 3000,
        what: 'third stderr warning line after restore and new change',
      });
      await sleep(200);
      assert.equal(errCap.lines.length, 3, `expected strictly 3 stderr lines after third change, got:\n${errCap.text}`);
      assertRestartText(errCap.lines[2], { what: 'codex stderr change 3', app: 'Codex', causePattern: /address|person/i });
    });

    for (const [harness, app, patch, causePattern] of [
      ['claude-code', 'Claude', { project: 'other-project' }, /project/i],
      ['copilot', 'GitHub Copilot', { machine: 'mac-b' }, /address|machine/i],
    ]) {
      await t.test(`${harness} (${app}) without mailroom.onError writes once per change to stderr`, async (st) => {
        const s = scratch(st, `issue142-ts-stderr-${harness}-`);
        const me = makeHome(s, 'home', harness);
        const google = fakeGoogle({ emptyWaitMs: 10 });
        google.addSubscription(`inbox-${me.id}`);
        google.addSubscription(`dir-${me.id}`);
        const pubsub = google.client(`ts-stderr-${harness}`);
        const { input, output } = mcpStreams();
        const client = mcpClient(input, output, { timeoutMs: 10_000 });
        const errSink = sink();

        const server = await startToolServer({
          harness,
          home: me.home,
          input,
          output,
          stderr: errSink,
          pubsub,
          tokens: TOKENS,
          certs,
          submitTimeoutMs: 250,
          mailroom: { ...FAST },
        });
        st.after(async () => {
          client.end();
          await within(server.closed, 5000, `${harness} stderr server closed`).catch(() => {});
        });

        await client.initialize();
        await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 5000, what: `${harness} active` });

        patchConfig(me.dir, patch);
        const nonEmptyLines = () => errSink.lines.filter((l) => l.length > 0);
        await waitFor(() => server.mailroom.state === 'standby' && nonEmptyLines().length >= 1, {
          timeoutMs: 3000,
          what: `${harness} standby + stderr line`,
        });
        await sleep(220); // several acquireEveryMs rounds
        assert.equal(nonEmptyLines().length, 1, `${harness}: expected strictly 1 stderr line, got:\n${errSink.text}`);
        assertRestartText(nonEmptyLines()[0], { what: `${harness} stderr`, app, causePattern });
      });
    }

    await t.test('transient non-HEYFLEET_CONFIG_CHANGED mailroom error writes one line to stderr, without its text, when no onError is passed', async (st) => {
      const s = scratch(st, 'issue142-ts-stderr-transient-');
      const me = makeHome(s, 'home', 'codex');
      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      let failedOnce = false;
      const pubsub = google.client('ts-transient', {
        pull() {
          if (!failedOnce) {
            failedOnce = true;
            return new Error('transient pull boom');
          }
          return null;
        },
      });
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 10_000 });
      const errCap = captureStderr(st);

      const server = await startToolServer({
        harness: 'codex',
        home: me.home,
        input,
        output,
        pubsub,
        tokens: TOKENS,
        certs,
        submitTimeoutMs: 250,
        mailroom: { ...FAST },
      });
      st.after(async () => {
        client.end();
        await within(server.closed, 5000, 'transient server closed').catch(() => {});
      });

      await client.initialize();
      await waitFor(() => failedOnce && pubsub.pulls >= 4, {
        timeoutMs: 5000,
        what: 'mailroom to hit transient pull error and keep pulling',
      });
      assert.equal(server.mailroom.state, 'active');
      assert.equal(errCap.lines.length, 1, `expected strictly 1 stderr line for another error, got:\n${errCap.text}`);
      assert.ok(errCap.lines[0].startsWith('heyfleet tool server: '), errCap.lines[0]);
      assert.match(errCap.lines[0], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, errCap.lines[0]);
      assert.ok(errCap.lines[0].includes('Codex'), errCap.lines[0]);
      assert.doesNotMatch(errCap.lines[0], FORBIDDEN_CLI, errCap.lines[0]);
      assert.ok(!errCap.text.includes('transient pull boom'), `an unknown error is named by its kind only: ${errCap.text}`);
    });
  });
});

// ============================================================ 2. Antigravity sidecar mailroom & tool server

describe('changed config.json: Antigravity mailroom sidecar and tool server', () => {
  test('startAntigravityMailroom stops when real card refresh becomes due after machine/person change (no kick), releases lease, and reports/logs quit Antigravity advice', { ...T, concurrency: true }, async (t) => {
    const cases = []; // side by side: each has its own home, store and fake Google
    // Case 1: machine change with explicit onError callback
    cases.push(t.test('machine change (onError)', async (st) => {
      const s = scratch(st, 'issue142-agy-mr-m-');
      const me = makeHome(s, 'home', 'antigravity');
      const t0 = Date.now();
      seedExpiringRefreshCard(me.dir, me, { leadMs: REFRESH_LEAD_MS, now: t0 });

      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      const pubsub = google.client('agy-sc-1');
      const pulled = trackPulls(pubsub);
      const errors = [];

      const sc = await startAntigravityMailroom({
        home: me.home,
        env: {},
        pubsub,
        tokens: TOKENS,
        certs,
        checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
        sendMessage: async () => true,
        log: () => {},
        mailroom: { ...FAST, pollMs: 30000, retryMs: 30000, minEmptyGapMs: 30000, onError: (e) => errors.push(e) },
      });
      st.after(() => within(sc.stop(), 5000, 'sidecar stop').catch(() => {}));

      await waitFor(() => sc.mailroom.state === 'active', { timeoutMs: 5000, what: 'sidecar active' });
      await waitFor(
        () => pulled.has(`inbox-${me.id}`) && pulled.has(`dir-${me.id}`),
        { timeoutMs: 5000, what: 'sidecar initial inbox and directory pulls completed' },
      );
      const pullsBeforePatch = pubsub.pulls;
      assert.equal(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length, 0, 'pre-seeded card still fresh');

      const checkStore = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => checkStore.close());
      patchConfig(me.dir, { machine: 'mac-b' });
      storeCard(checkStore, makeSignedCard(me.identity, { address: 'owner/mac-b/antigravity', now: Date.now() }));
      recordPublishedCard(checkStore, {
        project: PROJECT,
        address: 'owner/mac-b/antigravity',
        account: ACCOUNT_A,
        code: me.code,
      });

      await waitFor(
        () =>
          (sc.mailroom.state === 'standby' && errors.length > 0) ||
          pubsub.publishes.some((p) => p.topic === DIRECTORY_TOPIC),
        { timeoutMs: REFRESH_WAIT_MS, what: 'sidecar scheduled refresh tick' },
      );
      const remaining = REFRESH_LEAD_MS + 120 - (Date.now() - t0);
      if (remaining > 0) await sleep(remaining);

      const cardAddrs = pubsub.publishes
        .filter((p) => p.topic === DIRECTORY_TOPIC)
        .map((p) => readCard(p.messages[0]).address);
      assert.deepEqual(cardAddrs, [], 'no old-address card republished');
      assert.equal(sc.mailroom.state, 'standby');
      assert.equal(pubsub.pulls, pullsBeforePatch, 'pull loops stayed asleep; scheduled card refresh triggered stop');
      await waitFor(() => leaseHolder(checkStore) === null, { timeoutMs: 3000, what: 'sidecar lease released' });

      const callsAfterStop = pubsub.calls.length;
      await sleep(200);
      assert.equal(pubsub.calls.length, callsAfterStop, 'no Pub/Sub calls after stop');

      const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(cfgErr, `expected HEYFLEET_CONFIG_CHANGED, got ${JSON.stringify(errors.map((e) => e?.message))}`);
      assertRestartText(cfgErr.message, { what: 'agy sidecar onError', app: 'Antigravity', causePattern: /address|machine/i });
    }));

    // Case 2: person change using default sidecar error logging (`log`)
    cases.push(t.test('person change (default log)', async (st) => {
      const s = scratch(st, 'issue142-agy-mr-p-');
      const me = makeHome(s, 'home', 'antigravity');
      const t0 = Date.now();
      seedExpiringRefreshCard(me.dir, me, { leadMs: REFRESH_LEAD_MS, now: t0 });

      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      const pubsub = google.client('agy-sc-2');
      const pulled = trackPulls(pubsub);
      const logged = [];

      const sc = await startAntigravityMailroom({
        home: me.home,
        env: {},
        pubsub,
        tokens: TOKENS,
        certs,
        checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
        sendMessage: async () => true,
        log: (...a) => logged.push(a.join(' ')),
        mailroom: { ...FAST, pollMs: 30000, retryMs: 30000, minEmptyGapMs: 30000 },
      });
      st.after(() => within(sc.stop(), 5000, 'sidecar stop').catch(() => {}));

      await waitFor(() => sc.mailroom.state === 'active', { timeoutMs: 5000, what: 'sidecar active' });
      await waitFor(
        () => pulled.has(`inbox-${me.id}`) && pulled.has(`dir-${me.id}`),
        { timeoutMs: 5000, what: 'sidecar initial inbox and directory pulls completed' },
      );
      const pullsBeforePatch = pubsub.pulls;
      assert.equal(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length, 0);

      const checkStore = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => checkStore.close());
      patchConfig(me.dir, { person: 'alice' });
      storeCard(checkStore, makeSignedCard(me.identity, { address: 'alice/mac-a/antigravity', now: Date.now() }));
      recordPublishedCard(checkStore, {
        project: PROJECT,
        address: 'alice/mac-a/antigravity',
        account: ACCOUNT_A,
        code: me.code,
      });

      await waitFor(
        () =>
          (sc.mailroom.state === 'standby' && logged.some((l) => /config\.json|restart|quit/i.test(l))) ||
          pubsub.publishes.some((p) => p.topic === DIRECTORY_TOPIC),
        { timeoutMs: REFRESH_WAIT_MS, what: 'sidecar standby + config-changed log' },
      );
      const remaining = REFRESH_LEAD_MS + 120 - (Date.now() - t0);
      if (remaining > 0) await sleep(remaining);

      const cardAddrs = pubsub.publishes
        .filter((p) => p.topic === DIRECTORY_TOPIC)
        .map((p) => readCard(p.messages[0]).address);
      assert.deepEqual(cardAddrs, [], 'no old-address card republished');
      assert.equal(sc.mailroom.state, 'standby');
      assert.equal(pubsub.pulls, pullsBeforePatch, 'pull loops stayed asleep; scheduled card refresh triggered stop');
      await waitFor(() => leaseHolder(checkStore) === null, { timeoutMs: 3000, what: 'sidecar lease released' });

      const restartLog = logged.find((l) => /config\.json|restart|quit/i.test(l));
      assertRestartText(restartLog, { what: 'agy sidecar log', app: 'Antigravity', causePattern: /address|person/i });
    }));
    await Promise.all(cases);
  });

  test('startAntigravityToolServer refuses whoami and send (identified, temp, retry) with quit Antigravity advice after address, missing-field, project/account/robot, or corrupt config change', T, async (t) => {
    for (const [label, mutate, causePattern] of [
      ['machine change', (dir) => patchConfig(dir, { machine: 'mac-b' }), /address|machine/i],
      ['person change', (dir) => patchConfig(dir, { person: 'alice' }), /address|person/i],
      ['machine removed', (dir) => patchConfig(dir, { machine: undefined }), /address|machine/i],
      ['project change', (dir) => patchConfig(dir, { project: 'proj-b' }), /project/i],
      ['account change', (dir) => patchConfig(dir, { account: OTHER_ACCOUNT }), /account/i],
      ['robot change', (dir) => patchConfig(dir, { robot: ROBOT_B }), /robot/i],
      ['corrupt config.json', (dir) => fs.writeFileSync(path.join(dir, 'config.json'), `{ broken "${RAW_SECRET_MARKER}"`, { mode: 0o600 }), null],
    ]) {
      await t.test(label, async (st) => {
        const s = scratch(st, 'issue142-agy-srv-');
        const me = makeHome(s, 'home', 'antigravity');
        const store = openStore(path.join(me.dir, 'store.db'));
        s.onCleanup(() => store.close());
        befriendOn(store, me.identity, B);

        const google = fakeGoogle({ emptyWaitMs: 10 });
        google.addSubscription(`inbox-${me.id}`);
        google.addSubscription(`dir-${me.id}`);
        const pubsub = google.client('agy-srv');
        const { input, output } = mcpStreams();
        const client = mcpClient(input, output, { timeoutMs: 10_000 });

        const server = await startAntigravityToolServer({
          home: me.home,
          env: {},
          parentExecutable: APP_LS,
          input,
          output,
          pubsub,
          tokens: TOKENS,
          certs,
          submitTimeoutMs: 2000,
          pollMs: 20,
          takeoverMs: 300,
          renewMs: 50,
          leaseRetryMs: 20,
        });
        st.after(async () => {
          client.end();
          await within(server.closed, 5000, 'agy server closed').catch(() => {});
        });

        await client.initialize();
        const initWho = await client.call('whoami', { name: 'kq', chat_ticket: issueTicket(store, { chat: 'conv-1' }) });
        assert.notEqual(initWho.isError, true, textOf(initWho));
        const initSend = await client.call('send', {
          to: B_KQ,
          body: 'before change',
          chat_ticket: issueTicket(store, { chat: 'conv-1' }),
        });
        assert.notEqual(initSend.isError, true, textOf(initSend));
        const initMsgId = noticeRows(store).at(-1).payload.messageId;
        const pubsBefore = pubsub.publishes.length;
        const rowsBefore = noticeRows(store).length;

        mutate(me.dir);

        // whoami without args and with name
        const w1 = await client.call('whoami', { chat_ticket: issueTicket(store, { chat: 'conv-1' }) });
        assert.equal(w1.isError, true, textOf(w1));
        assert.ok(!textOf(w1).includes(me.address), textOf(w1));
        assert.ok(!textOf(w1).includes(RAW_SECRET_MARKER), textOf(w1));
        if (causePattern) assertRestartText(textOf(w1), { what: `agy ${label} whoami(conv-1)`, app: 'Antigravity', causePattern, oldAddress: me.address });

        const w2 = await client.call('whoami', { name: 'ops', chat_ticket: issueTicket(store, { chat: 'conv-2' }) });
        assert.equal(w2.isError, true, textOf(w2));
        assert.equal(chatIdentity(store, 'conv-2'), null, 'no chat identity set');
        assert.ok(!textOf(w2).includes(RAW_SECRET_MARKER), textOf(w2));

        // send: identified, temp, retry — must NOT enqueue and must NOT transient-drain to Pub/Sub
        const s1 = await client.call('send', {
          to: B_KQ,
          body: 'blocked identified',
          chat_ticket: issueTicket(store, { chat: 'conv-1' }),
        });
        assert.equal(s1.isError, true, textOf(s1));
        assert.ok(!textOf(s1).includes(me.address), textOf(s1));
        assert.ok(!textOf(s1).includes(RAW_SECRET_MARKER), textOf(s1));
        if (causePattern) assertRestartText(textOf(s1), { what: `agy ${label} send(identified)`, app: 'Antigravity', causePattern, oldAddress: me.address });

        const s2 = await client.call('send', {
          from: 'kq',
          reply_to: `${me.address}/kq/home`,
          to: B_KQ,
          body: 'blocked temp',
        });
        assert.equal(s2.isError, true, textOf(s2));
        if (causePattern) assertRestartText(textOf(s2), { what: `agy ${label} send(temp)`, app: 'Antigravity', causePattern, oldAddress: me.address });

        const s3 = await client.call('send', {
          retry: initMsgId,
          chat_ticket: issueTicket(store, { chat: 'conv-1' }),
        });
        assert.equal(s3.isError, true, textOf(s3));
        if (causePattern) assertRestartText(textOf(s3), { what: `agy ${label} send(retry)`, app: 'Antigravity', causePattern, oldAddress: me.address });

        assert.equal(noticeRows(store).length, rowsBefore, 'no new outbox row enqueued');
        assert.equal(pubsub.publishes.length, pubsBefore, 'zero new Pub/Sub publishes');
      });
    }
  });

  test('Antigravity mailroom and tool server keep working on harmless config variations (case/whitespace and fallback)', T, async (t) => {
    const s = scratch(t, 'issue142-agy-ok-');
    const me = makeHome(s, 'home', 'antigravity');
    const store = openStore(path.join(me.dir, 'store.db'));
    s.onCleanup(() => store.close());
    befriendOn(store, me.identity, B);

    const google = fakeGoogle({ emptyWaitMs: 10 });
    google.addSubscription(`inbox-${me.id}`);
    google.addSubscription(`dir-${me.id}`);
    const scPub = google.client('agy-sc-ok');
    const srvPub = google.client('agy-srv-ok');
    const errors = [];

    const sc = await startAntigravityMailroom({
      home: me.home,
      env: {},
      pubsub: scPub,
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: async () => true,
      log: () => {},
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
    });
    t.after(() => within(sc.stop(), 5000, 'sidecar stop').catch(() => {}));
    await waitFor(() => sc.mailroom.state === 'active', { timeoutMs: 5000, what: 'sidecar active' });

    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const server = await startAntigravityToolServer({
      home: me.home,
      env: {},
      parentExecutable: APP_LS,
      input,
      output,
      pubsub: srvPub,
      tokens: TOKENS,
      certs,
      submitTimeoutMs: 3000,
    });
    t.after(async () => {
      client.end();
      await within(server.closed, 5000, 'agy server closed').catch(() => {});
    });
    await client.initialize();

    patchConfig(me.dir, { person: '  Owner ', machine: ' MAC-A ', fallback: 'ops' });
    sc.mailroom.kick();
    await sleep(150);
    assert.equal(sc.mailroom.state, 'active');
    assert.deepEqual(errors, []);

    const w = await client.call('whoami', { name: 'kq', chat_ticket: issueTicket(store, { chat: 'conv-ok' }) });
    assert.notEqual(w.isError, true, textOf(w));
    const sent = await client.call('send', {
      to: B_KQ,
      body: 'agy harmless config works',
      chat_ticket: issueTicket(store, { chat: 'conv-ok' }),
    });
    assert.notEqual(sent.isError, true, textOf(sent));
    assert.ok(textOf(sent).startsWith('published'), textOf(sent));
  });
});

// ============================================================ 3. Orca mailroom & tool server

describe('changed config.json: Orca mailroom and tool server', () => {
  test('startOrcaMailroom stops when real card refresh becomes due after machine/person change (no kick), releases lease, and reports/logs quit Orca advice', { ...T, concurrency: true }, async (t) => {
    const cases = []; // side by side: each has its own home, store and fake Google
    // Case 1: machine change with onError
    cases.push(t.test('machine change (onError)', async (st) => {
      const s = scratch(st, 'issue142-orca-mr-m-');
      const me = makeHome(s, 'home', 'orca');
      const t0 = Date.now();
      seedExpiringRefreshCard(me.dir, me, { leadMs: REFRESH_LEAD_MS, now: t0 });

      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      const pubsub = google.client('orca-mr-1');
      const pulled = trackPulls(pubsub);
      const errors = [];

      const running = await startOrcaMailroom({
        home: me.home,
        orcaBin: '/usr/bin/true',
        orca: async () => ({ ok: true, result: { worktrees: [] } }),
        openTerminal: async () => ({ terminalId: 't1' }),
        closeTerminal: async () => {},
        pubsub,
        tokens: TOKENS,
        certs,
        mailroom: { ...FAST, pollMs: 30000, retryMs: 30000, minEmptyGapMs: 30000, onError: (e) => errors.push(e) },
        log: () => {},
      });
      st.after(() => within(running.stop(), 5000, 'orca mailroom stop').catch(() => {}));

      await waitFor(() => running.mailroom.state === 'active', { timeoutMs: 5000, what: 'orca active' });
      await waitFor(
        () => pulled.has(`inbox-${me.id}`) && pulled.has(`dir-${me.id}`),
        { timeoutMs: 5000, what: 'orca initial inbox and directory pulls completed' },
      );
      const pullsBeforePatch = pubsub.pulls;
      assert.equal(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length, 0);

      const checkStore = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => checkStore.close());
      patchConfig(me.dir, { machine: 'mac-b' });
      storeCard(checkStore, makeSignedCard(me.identity, { address: 'owner/mac-b/orca', now: Date.now() }));
      recordPublishedCard(checkStore, {
        project: PROJECT,
        address: 'owner/mac-b/orca',
        account: ACCOUNT_A,
        code: me.code,
      });

      await waitFor(
        () =>
          (running.mailroom.state === 'standby' && errors.length > 0) ||
          pubsub.publishes.some((p) => p.topic === DIRECTORY_TOPIC),
        { timeoutMs: REFRESH_WAIT_MS, what: 'orca scheduled refresh tick' },
      );
      const remaining = REFRESH_LEAD_MS + 120 - (Date.now() - t0);
      if (remaining > 0) await sleep(remaining);

      const cardAddrs = pubsub.publishes
        .filter((p) => p.topic === DIRECTORY_TOPIC)
        .map((p) => readCard(p.messages[0]).address);
      assert.deepEqual(cardAddrs, [], 'no old-address card republished');
      assert.equal(running.mailroom.state, 'standby');
      assert.equal(pubsub.pulls, pullsBeforePatch, 'pull loops stayed asleep; scheduled card refresh triggered stop');
      await waitFor(() => leaseHolder(checkStore) === null, { timeoutMs: 3000, what: 'orca lease released' });

      const callsAfterStop = pubsub.calls.length;
      await sleep(200);
      assert.equal(pubsub.calls.length, callsAfterStop, 'no Pub/Sub calls after stop');

      const cfgErr = errors.find((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED');
      assert.ok(cfgErr, `expected HEYFLEET_CONFIG_CHANGED, got ${JSON.stringify(errors.map((e) => e?.message))}`);
      assertRestartText(cfgErr.message, { what: 'orca mailroom onError', app: 'Orca', causePattern: /address|machine/i });
    }));

    // Case 2: person change using default log
    cases.push(t.test('person change (default log)', async (st) => {
      const s = scratch(st, 'issue142-orca-mr-p-');
      const me = makeHome(s, 'home', 'orca');
      const t0 = Date.now();
      seedExpiringRefreshCard(me.dir, me, { leadMs: REFRESH_LEAD_MS, now: t0 });

      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${me.id}`);
      google.addSubscription(`dir-${me.id}`);
      const pubsub = google.client('orca-mr-2');
      const pulled = trackPulls(pubsub);
      const logged = [];

      const running = await startOrcaMailroom({
        home: me.home,
        orcaBin: '/usr/bin/true',
        orca: async () => ({ ok: true, result: { worktrees: [] } }),
        openTerminal: async () => ({ terminalId: 't1' }),
        closeTerminal: async () => {},
        pubsub,
        tokens: TOKENS,
        certs,
        mailroom: { ...FAST, pollMs: 30000, retryMs: 30000, minEmptyGapMs: 30000 },
        log: (...a) => logged.push(a.join(' ')),
      });
      st.after(() => within(running.stop(), 5000, 'orca mailroom stop').catch(() => {}));

      await waitFor(() => running.mailroom.state === 'active', { timeoutMs: 5000, what: 'orca active' });
      await waitFor(
        () => pulled.has(`inbox-${me.id}`) && pulled.has(`dir-${me.id}`),
        { timeoutMs: 5000, what: 'orca initial inbox and directory pulls completed' },
      );
      const pullsBeforePatch = pubsub.pulls;
      assert.equal(pubsub.publishes.filter((p) => p.topic === DIRECTORY_TOPIC).length, 0);

      const checkStore = openStore(path.join(me.dir, 'store.db'));
      s.onCleanup(() => checkStore.close());
      patchConfig(me.dir, { person: 'alice' });
      storeCard(checkStore, makeSignedCard(me.identity, { address: 'alice/mac-a/orca', now: Date.now() }));
      recordPublishedCard(checkStore, {
        project: PROJECT,
        address: 'alice/mac-a/orca',
        account: ACCOUNT_A,
        code: me.code,
      });

      await waitFor(
        () =>
          (running.mailroom.state === 'standby' && logged.some((l) => /config\.json|restart|quit/i.test(l))) ||
          pubsub.publishes.some((p) => p.topic === DIRECTORY_TOPIC),
        { timeoutMs: REFRESH_WAIT_MS, what: 'orca mailroom standby + config-changed log' },
      );
      const remaining = REFRESH_LEAD_MS + 120 - (Date.now() - t0);
      if (remaining > 0) await sleep(remaining);

      const cardAddrs = pubsub.publishes
        .filter((p) => p.topic === DIRECTORY_TOPIC)
        .map((p) => readCard(p.messages[0]).address);
      assert.deepEqual(cardAddrs, [], 'no old-address card republished');
      assert.equal(running.mailroom.state, 'standby');
      assert.equal(pubsub.pulls, pullsBeforePatch, 'pull loops stayed asleep; scheduled card refresh triggered stop');
      await waitFor(() => leaseHolder(checkStore) === null, { timeoutMs: 3000, what: 'orca lease released' });

      const restartLog = logged.find((l) => /config\.json|restart|quit/i.test(l));
      assertRestartText(restartLog, { what: 'orca mailroom log', app: 'Orca', causePattern: /address|person/i });
    }));
    await Promise.all(cases);
  });

  async function orcaServerWorld(t) {
    const s = scratch(t, 'issue142-orca-srv-');
    const home = path.join(s.dir, 'home');
    const base = Date.now() - MINUTE;
    const ctx = orcaStore(s, home, { base, identity: true });
    const kq = makeBotFolder(home, 'kq', KQ_ID);
    const helper = makeBotFolder(home, 'helper', HELPER_ID);
    holdHome(ctx.store, 'kq');
    holdHome(ctx.store, 'helper');
    ctx.lease.release();
    const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
    const helperChats = chatsOf('helper', [{ id: HELPER_S, home: true }]);
    const fake = fakeOrca({
      ps: psOf([
        botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), workerChat(WORKER_S)]),
        botHome(helper.path, 'helper', [ownChat(HELPER_S)]),
      ]),
      chats: { [KQ_ID]: kqChats, kq: kqChats, [HELPER_ID]: helperChats, helper: helperChats },
    });
    const dir = path.join(home, '.heyfleet', 'orca');
    const serve = async (sessionId, { submitTimeoutMs = 200 } = {}) => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 10_000 });
      const server = await startOrcaToolServer({
        home,
        env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: sessionId },
        orca: fake.orca,
        input,
        output,
        submitTimeoutMs,
      });
      t.after(async () => {
        client.end();
        await within(server.closed, 5000, 'orca server closed').catch(() => {});
      });
      await client.initialize();
      return client;
    };
    return { s, home, dir, store: ctx.store, serve, address: 'owner/mac-a/orca' };
  }

  test('startOrcaToolServer refuses whoami and send (Home Chat, own chat, worker chat, and retry) with quit Orca advice after address, missing-field, project/account/robot, or corrupt config change', T, async (t) => {
    for (const [label, mutate, causePattern] of [
      ['machine change', (dir) => patchConfig(dir, { machine: 'mac-b' }), /address|machine/i],
      ['person change', (dir) => patchConfig(dir, { person: 'alice' }), /address|person/i],
      ['machine removed', (dir) => patchConfig(dir, { machine: undefined }), /address|machine/i],
      ['project change', (dir) => patchConfig(dir, { project: 'proj-b' }), /project/i],
      ['account change', (dir) => patchConfig(dir, { account: OTHER_ACCOUNT }), /account/i],
      ['robot change', (dir) => patchConfig(dir, { robot: ROBOT_B }), /robot/i],
      ['corrupt config.json', (dir) => fs.writeFileSync(path.join(dir, 'config.json'), `{ broken "${RAW_SECRET_MARKER}"`, { mode: 0o600 }), null],
    ]) {
      await t.test(label, async (st) => {
        const w = await orcaServerWorld(st);
        const homeChat = await w.serve(HOME_S);
        const own = await w.serve(OWN_S);
        const worker = await w.serve(WORKER_S);

        // Baseline: Home Chat whoami works and enqueues one send before config changes so retry has a real messageId.
        const initWho = await homeChat.call('whoami', {});
        assert.notEqual(initWho.isError, true, textOf(initWho));
        assert.ok(textOf(initWho).includes(`${w.address}/kq/home`));

        const initSend = await homeChat.call('send', { to: B_KQ, body: 'before change' });
        assert.notEqual(initSend.isError, true, textOf(initSend));
        const initMsgId = noticeRows(w.store).at(-1).payload.messageId;
        const rowsBefore = noticeRows(w.store).length;

        mutate(w.dir);

        // 1) Home Chat whoami (no args)
        const w1 = await homeChat.call('whoami', {});
        assert.equal(w1.isError, true, textOf(w1));
        assert.ok(!textOf(w1).includes(w.address), textOf(w1));
        assert.ok(!textOf(w1).includes(RAW_SECRET_MARKER), textOf(w1));
        if (causePattern) assertRestartText(textOf(w1), { what: `orca ${label} whoami(home)`, app: 'Orca', causePattern, oldAddress: w.address });

        // 2) Own chat whoami with bot+chat -> refused and sets no identity
        const w2 = await own.call('whoami', { bot: 'kq', chat: 'review' });
        assert.equal(w2.isError, true, textOf(w2));
        assert.equal(chatIdentity(w.store, OWN_S), null, 'must not set own chat identity');
        assert.ok(!textOf(w2).includes(w.address), textOf(w2));
        assert.ok(!textOf(w2).includes(RAW_SECRET_MARKER), textOf(w2));
        if (causePattern) assertRestartText(textOf(w2), { what: `orca ${label} whoami(own)`, app: 'Orca', causePattern, oldAddress: w.address });

        // 3) Home Chat send (no reply_to)
        const s1 = await homeChat.call('send', { to: B_KQ, body: 'blocked home' });
        assert.equal(s1.isError, true, textOf(s1));
        assert.ok(!textOf(s1).includes(w.address), textOf(s1));
        assert.ok(!textOf(s1).includes(RAW_SECRET_MARKER), textOf(s1));
        if (causePattern) assertRestartText(textOf(s1), { what: `orca ${label} send(home)`, app: 'Orca', causePattern, oldAddress: w.address });

        // 4) Worker chat send (temporary chat with from + reply_to)
        const s2 = await worker.call('send', {
          from: 'kq',
          reply_to: `${w.address}/kq/home`,
          to: B_KQ,
          body: 'blocked worker',
        });
        assert.equal(s2.isError, true, textOf(s2));
        assert.ok(!textOf(s2).includes(w.address), textOf(s2));
        if (causePattern) assertRestartText(textOf(s2), { what: `orca ${label} send(worker)`, app: 'Orca', causePattern, oldAddress: w.address });

        // 5) Retry of earlier messageId
        const s3 = await homeChat.call('send', { retry: initMsgId });
        assert.equal(s3.isError, true, textOf(s3));
        if (causePattern) assertRestartText(textOf(s3), { what: `orca ${label} send(retry)`, app: 'Orca', causePattern, oldAddress: w.address });

        assert.equal(noticeRows(w.store).length, rowsBefore, 'no new outbox row enqueued');
      });
    }
  });

  test('Orca mailroom and tool server keep working on harmless config variations', T, async (t) => {
    const w = await orcaServerWorld(t);
    const homeChat = await w.serve(HOME_S);

    const google = fakeGoogle({ emptyWaitMs: 10 });
    google.addSubscription(`inbox-${idText(A.id)}`);
    google.addSubscription(`dir-${idText(A.id)}`);
    const pubsub = google.client('orca-ok');
    const errors = [];

    const running = await startOrcaMailroom({
      home: w.home,
      orcaBin: '/usr/bin/true',
      orca: async () => ({ ok: true, result: { worktrees: [] } }),
      openTerminal: async () => ({ terminalId: 't1' }),
      closeTerminal: async () => {},
      pubsub,
      tokens: TOKENS,
      certs,
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
      log: () => {},
    });
    t.after(() => within(running.stop(), 5000, 'orca mailroom stop').catch(() => {}));
    await waitFor(() => running.mailroom.state === 'active', { timeoutMs: 5000, what: 'orca mailroom active' });

    patchConfig(w.dir, { person: '  Owner ', machine: ' MAC-A ', fallback: 'ops' });
    running.mailroom.kick();
    await sleep(150);
    assert.equal(running.mailroom.state, 'active');
    assert.deepEqual(errors, []);

    const who = await homeChat.call('whoami', {});
    assert.notEqual(who.isError, true, textOf(who));
    assert.ok(textOf(who).includes(`${w.address}/kq/home`));

    const sent = await homeChat.call('send', { to: B_KQ, body: 'orca harmless config works' });
    assert.notEqual(sent.isError, true, textOf(sent));
    assert.ok(textOf(sent).startsWith('published'), textOf(sent));
  });
});
