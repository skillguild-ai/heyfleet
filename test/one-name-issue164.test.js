// Tests that the product is named heyfleet everywhere, and guards against the
// return of its old name. No network calls; never touches the real home directory.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createPrivateKey, randomBytes, sign as cryptoSign } from 'node:crypto';

import { MAGIC, encodeSigned, decodeSigned } from '../core/wire.js';
import { seal, open } from '../core/seal.js';
import { signBoth, verifyBoth } from '../core/signature.js';
import { encapsulate, deriveKeyPair } from '../core/xwing.js';
import { cardKeys, makeCard, readCard, readDirectory } from '../core/directory.js';
import { receiveBatch } from '../core/receive.js';
import { heyfleetDir, loadOrCreateIdentity } from '../core/identity.js';
import { setChat } from '../core/chats.js';
import { main as cliMain } from '../core/cli.js';
import { openStore } from '../core/store.js';
import { Lease } from '../core/lease.js';

import { promptHook as claudePromptHook } from '../plugins/claude-code/lib/plugin.js';
import { hintFor as codexHintFor } from '../plugins/codex/scripts/hint.js';
import { sessionStartFor as copilotSessionStartFor } from '../plugins/copilot/scripts/session-start.js';
import { preInvocationFor as antigravityPreInvocationFor } from '../plugins/antigravity/hooks/pre-invocation.js';
import { ticketFor as antigravityTicketFor } from '../plugins/antigravity/hooks/pre-tool-use.js';
import {
  PLUGIN_NAME as ANTIGRAVITY_PLUGIN_NAME,
  SERVER_NAME as ANTIGRAVITY_SERVER_NAME,
  FULL_SERVER_NAME as ANTIGRAVITY_FULL_SERVER_NAME,
} from '../plugins/antigravity/scripts/config.js';
import { startOrcaToolServer } from '../plugins/orca/bin/server.js';

import { requireLiveEnv } from './core/helpers/live-env.js';
import { repoRoot, scratch } from './core/helpers/procs.js';
import {
  A, B, T0, NOW, DAY, HOUR, SUBSCRIPTION, ACCOUNT_B, ADDRESS, HEX32,
  certs, frame, hex, mid, seedsOf, xwingPublic,
  notice, setup as setupStore, befriend, fakePubSub, acks, fakeTime,
} from './core/helpers/messages.js';
import { world, snapshot, sink, captureOutput } from './core/helpers/setup-fakes.js';
import { mcpStreams, mcpClient } from './core/helpers/mcp-client.js';
import {
  transcript as codexTranscript,
  hookInput as codexHookInput,
  envWithoutOrca,
} from './plugins/codex/helpers.js';
import {
  CHAT_1 as COPILOT_CHAT_1,
  appAncestry as copilotAppAncestry,
  lookups as copilotLookups,
  workspace as copilotWorkspace,
  sessionStartInput as copilotSessionStartInput,
} from './plugins/copilot/helpers.js';
import {
  preInvocationInput as antigravityPreInvocationInput,
  lazyToolInput as antigravityLazyToolInput,
  eagerToolInput as antigravityEagerToolInput,
} from './plugins/antigravity/helpers.js';
import { fakeOrca } from './plugins/orca/helpers.js';

// Split-part builders for legacy name variants so this file stays clean of any
// literal old-name token.
const OLD_A = 'agent';
const OLD_B = 'bgent';
const OLD_M = 'msg';
const OLD_HYPHEN = [OLD_A, OLD_M].join('-');
const OLD_UNDERSCORE = [OLD_A, OLD_M].join('_');
const OLD_SPACE = [OLD_A, OLD_M].join(' ');
const OLD_CAMEL = [OLD_A, 'Msg'].join('');
const OLD_PASCAL = ['Agent', 'Msg'].join('');
const OLD_UPPER_UNDERSCORE = [OLD_A.toUpperCase(), OLD_M.toUpperCase()].join('_');
const OLD_UPPER_HYPHEN = [OLD_A.toUpperCase(), OLD_M.toUpperCase()].join('-');
const OLD_BGENT = [OLD_B, OLD_M].join('-');
const OLD_MAGIC = `${OLD_HYPHEN}/1`;
const OLD_DOT_DIR = `.${OLD_HYPHEN}`;
const OLD_TILDE_DIR = `~/${OLD_DOT_DIR}`;

// Case-insensitive pattern covering hyphenated, underscored, space-separated,
// concatenated/camelCase, uppercase, and typo-prefix variants of the old name.
const OLD_NAME_RE = new RegExp(`[ab]${'gent'}[-_ ]?${OLD_M}`, 'i');

// RFC 8410 Ed25519 and RFC 9881 ML-DSA-65 PKCS8 private seed prefixes for
// hand-signing with explicit contexts in Section 1.1.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const MLDSA65_PKCS8_PREFIX = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');

const strBytes = (text) => frame(Buffer.from(text, 'utf8'));

function replaceMagic(signed, newMagic) {
  const magicLen = signed.readUInt32BE(0);
  const rest = signed.subarray(4 + magicLen);
  return Buffer.concat([strBytes(newMagic), rest]);
}

function handSeal(publicKey, attributes, plaintext, magicLabel) {
  const { ciphertext, sharedSecret } = encapsulate(publicKey);
  const nonce = randomBytes(12);
  const ad = Buffer.concat([
    strBytes(magicLabel),
    strBytes(attributes.v),
    strBytes(attributes.k),
    strBytes(attributes.to),
  ]);
  const cipher = createCipheriv('aes-256-gcm', sharedSecret, nonce);
  cipher.setAAD(ad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ciphertext, nonce, encrypted, tag]);
}

function handSignBoth(signed, seeds, mldsaContext) {
  const edKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seeds.ed25519)]),
    format: 'der',
    type: 'pkcs8',
  });
  const mlKey = createPrivateKey({
    key: Buffer.concat([MLDSA65_PKCS8_PREFIX, Buffer.from(seeds.mldsa)]),
    format: 'der',
    type: 'pkcs8',
  });
  const ed25519 = cryptoSign(null, signed, edKey);
  const mldsa = cryptoSign(null, signed, { key: mlKey, context: Buffer.from(mldsaContext, 'utf8') });
  return { ed25519, mldsa };
}

function readRepo(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}

function readRepoJson(rel) {
  return JSON.parse(readRepo(rel));
}

// ============================================================ 1.1 Wire, seal, signature, directory, receive

describe('wire, seal, signature, directory, and receive enforce heyfleet/1', () => {
  test('core/wire.js MAGIC is heyfleet/1, encodes with str(heyfleet/1), and refuses other labels with HEYFLEET_FORMAT', () => {
    assert.equal(MAGIC, 'heyfleet/1');
    const message = {
      kind: 'notice',
      from: B.id,
      to: A.id,
      id: mid(0x11),
      created: T0,
      expires: T0 + HOUR,
      account: ACCOUNT_B,
      payload: {
        fromBot: 'kq-b',
        toBot: 'kq',
        toChat: '',
        replyTo: 'owner/mac-b/codex/kq-b/home',
        wake: false,
        body: 'hello under one name',
      },
    };
    const encoded = encodeSigned(message);
    assert.deepEqual(
      encoded.subarray(0, 4 + Buffer.byteLength('heyfleet/1')),
      strBytes('heyfleet/1'),
      'encoded signed bytes start with str("heyfleet/1")',
    );
    const decoded = decodeSigned(encoded);
    assert.equal(decoded.kind, 'notice');
    assert.equal(decoded.payload.body, 'hello under one name');

    for (const badMagic of [OLD_MAGIC, 'other/1', 'heyfleet/2', '']) {
      const tampered = replaceMagic(encoded, badMagic);
      assert.throws(
        () => decodeSigned(tampered),
        (err) => err instanceof Error && err.code === 'HEYFLEET_FORMAT',
        `decodeSigned must reject magic ${JSON.stringify(badMagic)} with HEYFLEET_FORMAT`,
      );
    }
  });

  test('core/seal.js uses str(heyfleet/1) as first AD field and refuses ciphertext sealed with the old label', () => {
    const attrs = { v: '1', k: 'notice', to: 'aaaaaaaaaaaaaaaaaaaaaaaaaa' };
    const plaintext = Buffer.from('sealed payload check', 'utf8');
    const pub = xwingPublic(A);

    const sealed = seal(pub, attrs, plaintext);
    assert.deepEqual(open(A.xwingSeed, attrs, sealed), plaintext, 'seal/open round-trips');

    // Positive control: hand-sealing with heyfleet/1 AD opens cleanly.
    const handGood = handSeal(pub, attrs, plaintext, 'heyfleet/1');
    assert.deepEqual(open(A.xwingSeed, attrs, handGood), plaintext, 'hand-sealed heyfleet/1 opens');

    // Negative: hand-sealing with the old magic AD fails to open.
    const handOld = handSeal(pub, attrs, plaintext, OLD_MAGIC);
    assert.throws(
      () => open(A.xwingSeed, attrs, handOld),
      'open must fail on ciphertext sealed with the old AD magic',
    );
  });

  test('core/signature.js uses ML-DSA-65 context heyfleet/1 and rejects signatures made with the old context', () => {
    const signed = Buffer.from('signed bytes for context check', 'utf8');
    const keys = cardKeys(B);
    const publicKeys = { ed25519: keys.ed25519, mldsa: keys.mldsa };

    const sigs = signBoth(signed, seedsOf(B));
    assert.equal(verifyBoth(signed, sigs, publicKeys), true, 'signBoth/verifyBoth succeeds');

    // Positive control: hand-signing with heyfleet/1 context verifies.
    const handGood = handSignBoth(signed, seedsOf(B), 'heyfleet/1');
    assert.equal(verifyBoth(signed, handGood, publicKeys), true, 'hand-signed heyfleet/1 context verifies');

    // Negative: hand-signing with the old label context fails verification.
    const handOld = handSignBoth(signed, seedsOf(B), OLD_MAGIC);
    assert.equal(verifyBoth(signed, handOld, publicKeys), false, 'signature made with old ML-DSA-65 context fails');
  });

  test('core/directory.js readCard throws HEYFLEET_FORMAT on an old-label card and readDirectory refuses and acks it permanently and quietly per delivery', async (t) => {
    const { store, lease } = setupStore(t, { prefix: 'issue164-dir-' });
    const good = makeCard({ identity: B, address: ADDRESS.get(B), account: ACCOUNT_B, now: T0 });
    const parsedGood = readCard({ data: good.data, attributes: good.attributes });
    assert.equal(parsedGood.address, ADDRESS.get(B), 'valid heyfleet/1 card parses');

    // Build a card carrying the old wire label, signed with B's keys.
    const signedLen = good.data.readUInt32BE(0);
    const goodSigned = good.data.subarray(4, 4 + signedLen);
    const oldSigned = replaceMagic(goodSigned, OLD_MAGIC);
    const oldSigs = handSignBoth(oldSigned, seedsOf(B), OLD_MAGIC);
    const oldCardData = frame(oldSigned, oldSigs.ed25519, oldSigs.mldsa);
    const oldAttrs = { v: '1', k: 'card' };

    assert.throws(
      () => readCard({ data: oldCardData, attributes: oldAttrs }),
      (err) => err instanceof Error && err.code === 'HEYFLEET_FORMAT',
      'readCard must reject old-label card with HEYFLEET_FORMAT',
    );

    const cardsBefore = store.db.prepare('SELECT * FROM cards').all();
    const friendsBefore = store.db.prepare('SELECT * FROM friends').all();
    const auditCountBefore = store.db.prepare('SELECT count(*) AS n FROM audit').get().n;

    const time = fakeTime({ start: NOW });
    const pubsub = fakePubSub({
      pulls: [
        [{ ackId: 'ack-old-card', messageId: 'dir-old-1', data: oldCardData, attributes: oldAttrs }],
        [],
        [],
      ],
    });

    const captured = await captureOutput(() =>
      readDirectory({
        lease,
        pubsub,
        subscription: 'dir-test',
        clock: time.clock,
        sleep: time.sleep,
        emptyPulls: 2,
        minEmptyGapMs: 0,
      }),
    );
    assert.equal(captured.error, undefined, `readDirectory must not throw: ${captured.error?.stack}`);
    assert.equal(captured.written, '', 'readDirectory must emit no error line to stdout/stderr on an old-label card');

    const summary = captured.result;
    assert.equal(summary.refused, 1, 'one old-label card refused');
    assert.equal(summary.stored, 0, 'zero cards stored');
    assert.deepEqual(
      acks(pubsub).map((c) => c.ackIds),
      [['ack-old-card']],
      'old-label card delivery acknowledged so it never becomes an endless retry',
    );

    const auditRows = store.db.prepare('SELECT kind, result FROM audit ORDER BY seq').all();
    assert.equal(auditRows.length, auditCountBefore + 1, 'one refusal audit row recorded for this delivery');
    assert.equal(auditRows.at(-1).kind, 'card');
    assert.equal(auditRows.at(-1).result, 'HEYFLEET_FORMAT');

    assert.deepEqual(store.db.prepare('SELECT * FROM cards').all(), cardsBefore, 'cards table unchanged');
    assert.deepEqual(store.db.prepare('SELECT * FROM friends').all(), friendsBefore, 'friends table unchanged');

    // Positive control: a valid heyfleet/1 card in readDirectory is stored and acknowledged.
    const pubsubGood = fakePubSub({
      pulls: [
        [{ ackId: 'ack-good-card', messageId: 'dir-good-1', data: good.data, attributes: good.attributes }],
        [],
        [],
      ],
    });
    const goodSummary = await readDirectory({
      lease,
      pubsub: pubsubGood,
      subscription: 'dir-test',
      clock: time.clock,
      sleep: time.sleep,
      emptyPulls: 2,
      minEmptyGapMs: 0,
    });
    assert.equal(goodSummary.stored, 1, 'positive control: valid card stored');
    assert.equal(goodSummary.refused, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM cards').get().n, cardsBefore.length + 1);
  });

  test('core/receive.js receiveBatch refuses and acks old-label signed bytes and old-AD sealed messages permanently and quietly per delivery, leaving messages and friends unchanged', async (t) => {
    const { store, lease } = setupStore(t, { prefix: 'issue164-recv-' });
    befriend(store, B);

    const friendsBefore = store.db.prepare('SELECT * FROM friends ORDER BY id').all();
    const messagesBefore = store.db.prepare('SELECT * FROM messages ORDER BY message_id').all();

    // Case 1: sealed with heyfleet/1 AD, but signed bytes carry the old wire label.
    const base1 = notice({ n: 21, from: B, body: 'old wire label inside seal' });
    const oldSigned = replaceMagic(base1.signed, OLD_MAGIC);
    const sigs1 = signBoth(oldSigned, seedsOf(B));
    const plaintext1 = frame(oldSigned, sigs1.ed25519, sigs1.mldsa, Buffer.alloc(0));
    const attrs1 = base1.pulled.attributes;
    const oldInnerPulled = {
      ackId: 'ack-old-inner',
      messageId: 'pubsub-old-inner',
      data: seal(xwingPublic(A), attrs1, plaintext1),
      attributes: attrs1,
    };

    // Case 2: valid heyfleet/1 plaintext, but sealed with the old AD magic.
    const base2 = notice({ n: 22, from: B, body: 'old ad label on seal' });
    const attrs2 = base2.pulled.attributes;
    const oldAdPulled = {
      ackId: 'ack-old-ad',
      messageId: 'pubsub-old-ad',
      data: handSeal(xwingPublic(A), attrs2, base2.plaintext, OLD_MAGIC),
      attributes: attrs2,
    };

    const auditBefore = store.db.prepare('SELECT count(*) AS n FROM audit').get().n;

    const ps1 = fakePubSub();
    const out1 = await receiveBatch({
      lease,
      pubsub: ps1,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [oldInnerPulled],
      now: NOW,
      certs,
    });
    assert.equal(out1.results.length, 1);
    assert.equal(out1.results[0].result, 'refused');
    assert.equal(out1.results[0].reason, 'format');
    assert.deepEqual(acks(ps1).map((c) => c.ackIds), [['ack-old-inner']], 'old-inner delivery acknowledged so it never becomes an endless retry');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM audit').get().n, auditBefore + 1, 'one refusal audit row for old-inner delivery');

    const ps2 = fakePubSub();
    const out2 = await receiveBatch({
      lease,
      pubsub: ps2,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [oldAdPulled],
      now: NOW,
      certs,
    });
    assert.equal(out2.results.length, 1);
    assert.equal(out2.results[0].result, 'refused');
    assert.equal(out2.results[0].reason, 'cannot-open');
    assert.deepEqual(acks(ps2).map((c) => c.ackIds), [['ack-old-ad']], 'old-AD delivery acknowledged so it never becomes an endless retry');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM audit').get().n, auditBefore + 2, 'one refusal audit row for old-AD delivery');

    assert.deepEqual(store.db.prepare('SELECT * FROM messages ORDER BY message_id').all(), messagesBefore, 'messages unchanged');
    assert.deepEqual(store.db.prepare('SELECT * FROM friends ORDER BY id').all(), friendsBefore, 'friends unchanged');

    // Positive control: a valid heyfleet/1 notice from B is stored and acknowledged.
    const good = notice({ n: 23, from: B, body: 'valid heyfleet notice' });
    const ps3 = fakePubSub();
    const out3 = await receiveBatch({
      lease,
      pubsub: ps3,
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [good.pulled],
      now: NOW,
      certs,
    });
    assert.equal(out3.results[0].result, 'stored', 'positive control: valid notice stored');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages').get().n, messagesBefore.length + 1);
  });
});

// ============================================================ 1.2 Data folder and isolation from the old folder

// Populates a harness data directory (under either the old dot folder or
// .heyfleet) with identity A, config.json, and a store holding 1 unread notice
// for kq/home bound to `chatId`.
async function populateHarnessData(dir, harness, chatId) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const idFields = {
    v: 1,
    id: hex(A.id),
    xwingSeed: hex(A.xwingSeed),
    ed25519Seed: hex(A.ed25519Seed),
    mldsaSeed: hex(A.mldsaSeed),
  };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(idFields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      v: 1,
      harness,
      person: 'owner',
      machine: 'mac-a',
      project: 'example-project',
      account: 'owner@example.com',
      robot: null,
    }, null, 2) + '\n',
    { mode: 0o600 },
  );
  const store = openStore(path.join(dir, 'store.db'));
  try {
    const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
    assert.equal(lease.tryAcquire(), true);
    try {
      befriend(store, B, { now: T0 - DAY });
      const msg = notice({ n: 41, from: B, toBot: 'kq', toChat: '', body: 'unread in populated folder' });
      const out = await receiveBatch({
        lease,
        pubsub: fakePubSub(),
        subscription: SUBSCRIPTION,
        identity: A,
        batch: [msg.pulled],
        now: NOW,
        certs,
      });
      assert.equal(out.results[0].result, 'stored');
      const set = setChat(store, { chat: chatId, bot: 'kq', name: 'home' });
      assert.equal(set.status, 'set');
    } finally {
      lease.release();
    }
  } finally {
    store.close();
  }
}

describe('data stays under ~/.heyfleet only and ignores the old data folder', () => {
  test('core/identity.js heyfleetDir returns <home>/.heyfleet/<harness> for every harness', () => {
    const fakeHome = path.join('/virtual', 'user-home');
    for (const harness of ['claude-code', 'codex', 'orca', 'antigravity', 'copilot']) {
      const resolved = heyfleetDir(harness, { home: fakeHome });
      assert.equal(resolved, path.join(fakeHome, '.heyfleet', harness));
      assert.ok(!resolved.includes(OLD_DOT_DIR), 'must not reference old dot folder');
    }
  });

  test('CLI doctor ignores a populated old data folder, reports not set up, and leaves the old folder untouched', async (t) => {
    const w = world(t);
    const oldRoot = path.join(w.home, OLD_DOT_DIR);
    await populateHarnessData(path.join(oldRoot, 'claude-code'), 'claude-code', 'chat-old-1');
    const before = snapshot(oldRoot);
    assert.ok(Object.keys(before).length > 0, 'precondition: old data folder is populated');

    const stdout = sink();
    const stderr = sink();
    const code = await cliMain(['doctor'], { ...w.deps(), stdout, stderr });

    assert.equal(code, 1, `doctor with nothing set up under .heyfleet exits 1; stderr=${stderr.text}`);
    assert.match(stdout.text, /not set up/i, `doctor reports not set up; got:\n${stdout.text}`);
    assert.deepEqual(snapshot(oldRoot), before, 'old data folder is completely untouched (no reads/writes/WAL sidecars)');
    assert.equal(fs.existsSync(path.join(w.home, '.heyfleet')), false, '.heyfleet was not created');

    // Positive control: setting up under .heyfleet/claude-code IS seen by doctor (no longer "not set up" for claude-code).
    const newDir = path.join(w.home, '.heyfleet', 'claude-code');
    await populateHarnessData(newDir, 'claude-code', 'chat-new-1');
    const stdout2 = sink();
    const stderr2 = sink();
    await cliMain(['doctor', '--harness', 'claude-code'], { ...w.deps(), stdout: stdout2, stderr: stderr2 });
    assert.doesNotMatch(stdout2.text, /not set up/i, 'positive control: doctor reads .heyfleet/claude-code');
    assert.deepEqual(snapshot(oldRoot), before, 'old data folder remains untouched');
  });

  test('plugin hooks and Orca tool server ignore a populated old data folder and leave it untouched', async (t) => {
    const s = scratch(t, 'issue164-plugins-');
    const home = path.join(s.dir, 'home');
    const oldRoot = path.join(home, OLD_DOT_DIR);
    const env = envWithoutOrca();

    // Populate every harness under the old dot folder only (no .heyfleet).
    await populateHarnessData(path.join(oldRoot, 'claude-code'), 'claude-code', 'claude-chat-1');
    await populateHarnessData(path.join(oldRoot, 'codex'), 'codex', 'codex-chat-1');
    await populateHarnessData(path.join(oldRoot, 'copilot'), 'copilot', COPILOT_CHAT_1);
    await populateHarnessData(path.join(oldRoot, 'antigravity'), 'antigravity', 'conv-1');
    await populateHarnessData(path.join(oldRoot, 'orca'), 'orca', 'orca-home:kq');

    const before = snapshot(oldRoot);
    assert.ok(Object.keys(before).length > 0, 'precondition: old folder populated for all harnesses');

    // 1. Claude Code promptHook
    const claudeEnv = envWithoutOrca({
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      CLAUDE_CODE_HOST_SESSION_ID: 'claude-chat-1',
    });
    const claudeOut = claudePromptHook({
      env: claudeEnv,
      home,
      input: { session_id: 'claude-chat-1', hook_event_name: 'UserPromptSubmit' },
      now: NOW,
    });
    assert.equal(claudeOut, '', 'Claude Code promptHook emits nothing when only old folder exists');

    // 2. Codex hintFor
    const tPath = codexTranscript(s.dir, 'Codex Desktop');
    const codexOut = codexHintFor({
      input: codexHookInput({ session: 'codex-chat-1', transcriptPath: tPath }),
      env,
      home,
      now: NOW,
    });
    assert.equal(codexOut, '', 'Codex hintFor emits nothing when only old folder exists');

    // 3. Copilot sessionStartFor
    copilotWorkspace(home, COPILOT_CHAT_1, 'github/autopilot');
    const copilotOut = copilotSessionStartFor({
      input: copilotSessionStartInput({ sessionId: COPILOT_CHAT_1 }),
      env,
      home,
      now: NOW,
      ...copilotLookups(copilotAppAncestry()),
    });
    assert.ok(
      copilotOut === null || copilotOut === '' || copilotOut === '{}',
      `Copilot sessionStartFor emits no unread hint when only old folder exists; got ${JSON.stringify(copilotOut)}`,
    );

    // 4. Antigravity preInvocationFor
    const agyOut = antigravityPreInvocationFor({
      input: antigravityPreInvocationInput({ conversationId: 'conv-1' }),
      env,
      home,
      now: NOW,
    });
    assert.ok(
      agyOut === null || agyOut === '' || agyOut === '{}',
      `Antigravity preInvocationFor emits no unread hint when only old folder exists; got ${JSON.stringify(agyOut)}`,
    );

    // 5. Orca tool server
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const { orca } = fakeOrca();
    const serverDone = startOrcaToolServer({ home, env, orca, input, output });
    try {
      const init = await client.initialize();
      assert.equal(init.result?.serverInfo?.name, 'heyfleet', 'Orca MCP server reports name heyfleet');
      const whoamiResult = await client.call('whoami', {});
      const whoamiText = (whoamiResult.content ?? []).map((c) => c.text).join('');
      assert.match(whoamiText, /not set up|heyfleet setup/i, `Orca whoami reports not set up; got: ${whoamiText}`);
      assert.ok(!whoamiText.includes('owner/mac-a/orca'), 'Orca tool server must not expose old-folder address');
    } finally {
      client.end();
      await serverDone;
    }

    assert.deepEqual(snapshot(oldRoot), before, 'old data folder is completely untouched after all 5 plugin checks');
    assert.equal(fs.existsSync(path.join(home, '.heyfleet')), false, '.heyfleet was not created');

    // Positive contrast: populating .heyfleet/<harness> DOES produce the heyfleet unread hint.
    await populateHarnessData(path.join(home, '.heyfleet', 'claude-code'), 'claude-code', 'claude-chat-1');
    const claudePositive = claudePromptHook({
      env: claudeEnv,
      home,
      input: { session_id: 'claude-chat-1', hook_event_name: 'UserPromptSubmit' },
      now: NOW,
    });
    assert.match(String(claudePositive), /heyfleet: 1 unread for kq/, 'positive control: .heyfleet/claude-code produces unread hint');

    await populateHarnessData(path.join(home, '.heyfleet', 'codex'), 'codex', 'codex-chat-1');
    const codexPositive = codexHintFor({
      input: codexHookInput({ session: 'codex-chat-1', transcriptPath: tPath }),
      env,
      home,
      now: NOW,
    });
    assert.match(JSON.stringify(codexPositive), /heyfleet: 1 unread for kq/, 'positive control: .heyfleet/codex produces unread hint');

    await populateHarnessData(path.join(home, '.heyfleet', 'copilot'), 'copilot', COPILOT_CHAT_1);
    const copilotPositive = copilotSessionStartFor({
      input: copilotSessionStartInput({ sessionId: COPILOT_CHAT_1 }),
      env,
      home,
      now: NOW,
      ...copilotLookups(copilotAppAncestry()),
    });
    assert.match(String(copilotPositive), /heyfleet: 1 unread for kq/, 'positive control: .heyfleet/copilot produces unread hint');

    await populateHarnessData(path.join(home, '.heyfleet', 'antigravity'), 'antigravity', 'conv-1');
    const agyPositive = antigravityPreInvocationFor({
      input: antigravityPreInvocationInput({ conversationId: 'conv-1' }),
      env,
      home,
      now: NOW,
    });
    assert.match(JSON.stringify(agyPositive), /heyfleet: 1 unread for kq/, 'positive control: .heyfleet/antigravity produces unread hint');

    assert.deepEqual(snapshot(oldRoot), before, 'old data folder remains untouched even after positive controls');
  });
});

// ============================================================ 1.3 Live tests environment helper

describe('test/core/helpers/live-env.js requireLiveEnv', () => {
  test('returns trimmed { project, robot } when both HEYFLEET_LIVE_* vars are set', () => {
    const out = requireLiveEnv({
      HEYFLEET_LIVE_PROJECT: '  my-live-proj \n',
      HEYFLEET_LIVE_ROBOT: '\tbot@my-live-proj.iam.gserviceaccount.com  ',
    });
    assert.deepEqual(out, {
      project: 'my-live-proj',
      robot: 'bot@my-live-proj.iam.gserviceaccount.com',
    });
  });

  test('throws a single-line Error naming the missing variable(s) when project, robot, or both are unset/blank', () => {
    const cases = [
      [
        'missing project',
        { HEYFLEET_LIVE_ROBOT: 'bot@p.iam.gserviceaccount.com' },
        ['HEYFLEET_LIVE_PROJECT'],
        ['HEYFLEET_LIVE_ROBOT'],
      ],
      [
        'blank project',
        { HEYFLEET_LIVE_PROJECT: '   \t ', HEYFLEET_LIVE_ROBOT: 'bot@p.iam.gserviceaccount.com' },
        ['HEYFLEET_LIVE_PROJECT'],
        ['HEYFLEET_LIVE_ROBOT'],
      ],
      [
        'missing robot',
        { HEYFLEET_LIVE_PROJECT: 'my-live-proj' },
        ['HEYFLEET_LIVE_ROBOT'],
        ['HEYFLEET_LIVE_PROJECT'],
      ],
      [
        'blank robot',
        { HEYFLEET_LIVE_PROJECT: 'my-live-proj', HEYFLEET_LIVE_ROBOT: '' },
        ['HEYFLEET_LIVE_ROBOT'],
        ['HEYFLEET_LIVE_PROJECT'],
      ],
      [
        'both missing',
        {},
        ['HEYFLEET_LIVE_PROJECT', 'HEYFLEET_LIVE_ROBOT'],
        [],
      ],
      [
        'both blank',
        { HEYFLEET_LIVE_PROJECT: ' ', HEYFLEET_LIVE_ROBOT: '\n' },
        ['HEYFLEET_LIVE_PROJECT', 'HEYFLEET_LIVE_ROBOT'],
        [],
      ],
      [
        'only old env var names set',
        {
          [`${OLD_UPPER_UNDERSCORE}_LIVE_PROJECT`]: 'old-proj',
          [`${OLD_UPPER_UNDERSCORE}_LIVE_ROBOT`]: 'bot@old-proj.iam.gserviceaccount.com',
        },
        ['HEYFLEET_LIVE_PROJECT', 'HEYFLEET_LIVE_ROBOT'],
        [],
      ],
    ];

    for (const [label, env, mustName, mustNotName] of cases) {
      assert.throws(
        () => requireLiveEnv(env),
        (err) => {
          assert.ok(err instanceof Error, `${label}: throws Error`);
          assert.ok(err.message.trim().length > 0, `${label}: non-empty message`);
          assert.ok(!err.message.includes('\n'), `${label}: single plain line, got: ${JSON.stringify(err.message)}`);
          for (const v of mustName) {
            assert.ok(err.message.includes(v), `${label}: message must name ${v}; got: ${err.message}`);
          }
          for (const v of mustNotName) {
            assert.ok(!err.message.includes(v), `${label}: message should not blame set var ${v}; got: ${err.message}`);
          }
          return true;
        },
      );
    }
  });
});

// ============================================================ 1.4 Repository guard against return of the old name

const IDENTITY_SPEC = 'openspec/specs/identity-and-friends/spec.md';
const ALLOWED_HEADING = /^### Requirement: One name, heyfleet\s*$/;

function isExcludedRelPath(rel) {
  const norm = rel.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    norm.startsWith('openspec/changes/') ||
    norm.startsWith('spikes/') ||
    norm.startsWith('node_modules/') ||
    norm.startsWith('.tmp/') ||
    norm.startsWith('.git/')
  ) {
    return true;
  }
  return norm.split('/').includes('node_modules');
}

function listFilesForGuard(rootDir) {
  const names = [];
  if (fs.existsSync(path.join(rootDir, '.git'))) {
    const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    });
    assert.equal(res.status, 0, `git ls-files failed: ${res.error?.message ?? res.stderr}`);
    for (const raw of res.stdout.split('\0')) {
      if (!raw) continue;
      const norm = raw.replaceAll('\\', '/');
      if (isExcludedRelPath(norm)) continue;
      if (fs.existsSync(path.join(rootDir, norm))) names.push(norm);
    }
  } else {
    const walk = (relDir) => {
      const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (isExcludedRelPath(`${rel}/`)) continue;
          walk(rel);
        } else if (entry.isFile()) {
          if (isExcludedRelPath(rel)) continue;
          names.push(rel);
        }
      }
    };
    walk('');
  }
  return names.sort();
}

// Scans a map of relative POSIX paths -> Buffer | string for any variant of
// the old name in paths or file contents. Returns an array of "file:line: ..."
// or "file: old name in path" strings.
function findOldNameViolations(entries) {
  const violations = [];
  for (const [rawRel, content] of entries) {
    const rel = rawRel.replaceAll('\\', '/').replace(/^\.\//, '');
    if (isExcludedRelPath(rel)) continue;

    if (OLD_NAME_RE.test(rel)) {
      violations.push(`${rel}: old name in path`);
    }

    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    if (buf.includes(0)) continue; // skip binary content, path was already checked

    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const isIdentitySpec = rel === IDENTITY_SPEC;
    let inOneNameReq = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isIdentitySpec) {
        if (ALLOWED_HEADING.test(line)) {
          inOneNameReq = true;
        } else if (inOneNameReq && /^#{2,3}\s+/.test(line)) {
          inOneNameReq = false;
        }
      }

      const checked = isIdentitySpec && inOneNameReq
        ? line.replaceAll(OLD_TILDE_DIR, '')
        : line;

      if (OLD_NAME_RE.test(checked)) {
        violations.push(`${rel}:${i + 1}: old name found`);
      }
    }
  }
  return violations;
}

function scanDirectoryForOldName(rootDir) {
  const rels = listFilesForGuard(rootDir);
  const entries = rels.map((rel) => [rel, fs.readFileSync(path.join(rootDir, rel))]);
  return findOldNameViolations(entries);
}

describe('repository guard prevents return of the old name', () => {
  test('self-test: catches every variant of the old name in file contents with file and 1-based line number', () => {
    const variants = [
      OLD_HYPHEN,
      OLD_UPPER_UNDERSCORE,
      OLD_CAMEL,
      OLD_PASCAL,
      OLD_UNDERSCORE,
      OLD_SPACE,
      OLD_UPPER_HYPHEN,
      OLD_BGENT,
      `${OLD_HYPHEN}-project`,
    ];
    for (const token of variants) {
      const hits = findOldNameViolations([
        ['src/example.js', `line one\nline two\nconst x = "${token}";\nline four\n`],
      ]);
      assert.equal(hits.length, 1, `expected 1 hit for variant length=${token.length}, got ${JSON.stringify(hits)}`);
      assert.match(hits[0], /^src\/example\.js:3:/, `must report exact file:line, got ${hits[0]}`);
    }
  });

  test('self-test: catches the old name in file names and folder names', () => {
    const hits = findOldNameViolations([
      [`docs/${OLD_HYPHEN}.md`, 'clean content\n'],
      [`plugins/${OLD_UNDERSCORE}/index.js`, 'clean content\n'],
      [`core/${OLD_CAMEL}Helper.js`, 'clean content\n'],
    ]);
    assert.equal(hits.length, 3);
    assert.ok(hits[0].includes(`docs/${OLD_HYPHEN}.md`), hits[0]);
    assert.ok(hits[1].includes(`plugins/${OLD_UNDERSCORE}/index.js`), hits[1]);
    assert.ok(hits[2].includes(`core/${OLD_CAMEL}Helper.js`), hits[2]);
  });

  test('self-test: excludes openspec/changes/, spikes/, node_modules/, .tmp/, and .git/', () => {
    const hits = findOldNameViolations([
      [`openspec/changes/one-name/proposal.md`, `Mentions ${OLD_HYPHEN} and ${OLD_UPPER_UNDERSCORE}\n`],
      [`openspec/changes/archive/2026-12-20-old/${OLD_HYPHEN}.md`, `${OLD_HYPHEN}\n`],
      [`spikes/01-${OLD_HYPHEN}/notes.md`, `${OLD_HYPHEN}\n`],
      [`node_modules/${OLD_HYPHEN}/index.js`, `${OLD_HYPHEN}\n`],
      [`plugins/x/node_modules/${OLD_HYPHEN}/index.js`, `${OLD_HYPHEN}\n`],
      [`.tmp/${OLD_HYPHEN}/scratch.txt`, `${OLD_HYPHEN}\n`],
      [`.git/logs/HEAD`, `${OLD_HYPHEN}\n`],
    ]);
    assert.deepEqual(hits, []);
  });

  test('self-test: allowlists only ~/.<old-name> inside One name, heyfleet in identity-and-friends spec and rejects all other placements', () => {
    const allowedSpec = [
      '# identity-and-friends Specification',
      '',
      '### Requirement: Earlier requirement',
      'Everything here says heyfleet.',
      '',
      '### Requirement: One name, heyfleet',
      `Nothing SHALL read or write \`${OLD_TILDE_DIR}\`.`,
      `When \`${OLD_TILDE_DIR}\` exists, ignore it.`,
      '',
      '### Requirement: Later requirement',
      'Everything here also says heyfleet.',
    ].join('\n');
    assert.deepEqual(findOldNameViolations([[IDENTITY_SPEC, allowedSpec]]), [], 'allowed mentions pass');

    // Placement before the One name, heyfleet section must fail.
    const beforeSection = allowedSpec.replace(
      'Everything here says heyfleet.',
      `Do not use \`${OLD_TILDE_DIR}\`.`,
    );
    const hitsBefore = findOldNameViolations([[IDENTITY_SPEC, beforeSection]]);
    assert.equal(hitsBefore.length, 1);
    assert.match(hitsBefore[0], new RegExp(`^${IDENTITY_SPEC.replaceAll('/', '\\/')}:4:`));

    // Placement after the One name, heyfleet section must fail.
    const afterSection = allowedSpec.replace(
      'Everything here also says heyfleet.',
      `Do not use \`${OLD_TILDE_DIR}\`.`,
    );
    const hitsAfter = findOldNameViolations([[IDENTITY_SPEC, afterSection]]);
    assert.equal(hitsAfter.length, 1);
    assert.match(hitsAfter[0], new RegExp(`^${IDENTITY_SPEC.replaceAll('/', '\\/')}:11:`));

    // A non-tilde old-name token inside the One name, heyfleet section must STILL fail.
    const extraTokenInSection = allowedSpec.replace(
      `When \`${OLD_TILDE_DIR}\` exists, ignore it.`,
      `When \`${OLD_TILDE_DIR}\` or \`${OLD_MAGIC}\` exists, ignore it.`,
    );
    const hitsExtra = findOldNameViolations([[IDENTITY_SPEC, extraTokenInSection]]);
    assert.equal(hitsExtra.length, 1);
    assert.match(hitsExtra[0], new RegExp(`^${IDENTITY_SPEC.replaceAll('/', '\\/')}:8:`));

    // ~/.<old-name> in any other file must fail.
    const hitsOtherFile = findOldNameViolations([['README.md', `Never touch ${OLD_TILDE_DIR}.\n`]]);
    assert.equal(hitsOtherFile.length, 1);
    assert.match(hitsOtherFile[0], /^README\.md:1:/);
  });

  test('self-test: directory walk fallback (when .git is absent) excludes archived/spike folders and catches violations', (t) => {
    const s = scratch(t, 'issue164-walk-');
    const write = (rel, content) => {
      const abs = path.join(s.dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    write('openspec/changes/archive/old/spec.md', `${OLD_HYPHEN}\n`);
    write('spikes/old/readme.md', `${OLD_HYPHEN}\n`);
    write('node_modules/pkg/index.js', `${OLD_HYPHEN}\n`);
    write('README.md', 'heyfleet is clean\n');
    assert.deepEqual(scanDirectoryForOldName(s.dir), [], 'clean tree without .git passes');

    write('core/leaked.js', `// clean\nconst legacy = '${OLD_CAMEL}';\n`);
    const hits = scanDirectoryForOldName(s.dir);
    assert.equal(hits.length, 1);
    assert.match(hits[0], /^core\/leaked\.js:2:/);
  });

  test('repository scan: no file path or content outside excluded records contains the old name', () => {
    const violations = scanDirectoryForOldName(repoRoot);
    assert.deepEqual(violations, [], `old name found in repo:\n${violations.join('\n')}`);
  });
});

// ============================================================ 1.5 Package, manifests, marketplaces, heyfleet-orca, README

const TAGLINE = 'messages between your AI agents in different apps, on one computer or several';
const TAGLINE_PREFIX_RE = /^messages between your AI agents in different apps, on one computer or several\b/i;
const ROUTING_RE = /\b(?:job|work|task|app that|does it well|best|fits|another app)\b/i;
const ORCA_CENTRE_RE = /\borca\b.{0,40}\b(?:centre|center|main team|hub|primary)\b|\b(?:centre|center|main team|hub|primary)\b.{0,40}\borca\b/i;

// The Orca manifest is the page of the plugin in Orca's directory. Since 2026-12-23
// it has a text of its own there: not the shared first sentence, and it explains
// the routing by an example, a bot that asks another app to do something.
const ORCA_MANIFEST = 'plugins/orca/orca-plugin.json';
const ORCA_ROUTING_RE = /\bask\b[^.]*\b(?:Claude Code|Codex|Antigravity|GitHub Copilot)\b[^.]*\bto\b/;

function assertValidDescription(text, where, { requireRouting = true } = {}) {
  assert.equal(typeof text, 'string', `${where}: description must be a string`);
  if (where !== ORCA_MANIFEST) assert.match(text, TAGLINE_PREFIX_RE, `${where}: description must start with "${TAGLINE}"; got: ${JSON.stringify(text)}`);
  if (requireRouting) {
    assert.ok(text.length > TAGLINE.length + 5, `${where}: description must include routing rationale after the tagline`);
    assert.match(text, where === ORCA_MANIFEST ? ORCA_ROUTING_RE : ROUTING_RE, `${where}: description must explain routing work to the app that fits; got: ${JSON.stringify(text)}`);
  }
  assert.doesNotMatch(text, ORCA_CENTRE_RE, `${where}: description must never claim Orca is the centre; got: ${JSON.stringify(text)}`);
}

// The version is not pinned: each release raises it. It is one version, 0.2.0 (the
// first under the name heyfleet) or a later one, and all that carry one agree.
function assertHeyfleetVersion(version, where) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  assert.ok(m, `${where}: a version x.y.z; got: ${JSON.stringify(version)}`);
  const [major, minor] = m.slice(1).map(Number);
  assert.ok(major > 0 || minor >= 2, `${where}: 0.2.0 or later; got: ${version}`);
}

// Every version that a marketplace gives for itself or for a plugin is `version`.
function assertMarketplaceVersions(marketplace, version, where) {
  const given = [['version', marketplace], ['metadata.version', marketplace.metadata], ...(marketplace.plugins ?? []).map((plugin, i) => [`plugins[${i}].version`, plugin])];
  for (const [name, holder] of given) {
    if (holder && Object.hasOwn(holder, 'version')) assert.equal(holder.version, version, `${where} ${name}`);
  }
}

describe('package, manifests, marketplaces, heyfleet-orca, and shortened Google README', () => {
  test('package.json has @skillguild/heyfleet, heyfleet bin, skillguild-ai/heyfleet URLs, version 0.2.0 or later (the same in package-lock.json), and tagline description', () => {
    const pkg = readRepoJson('package.json');
    assert.equal(pkg.name, '@skillguild/heyfleet');
    assert.deepEqual(pkg.bin, { heyfleet: 'core/cli.js' });
    assert.equal(pkg.bin[OLD_HYPHEN], undefined);
    assert.equal(pkg.repository?.url, 'git+https://github.com/skillguild-ai/heyfleet.git');
    assert.equal(pkg.homepage, 'https://github.com/skillguild-ai/heyfleet#readme');
    assert.equal(pkg.bugs?.url, 'https://github.com/skillguild-ai/heyfleet/issues');
    assertHeyfleetVersion(pkg.version, 'package.json');
    const lock = readRepoJson('package-lock.json');
    assert.equal(lock.version, pkg.version, 'package-lock.json version');
    assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json packages[""].version');
    assertValidDescription(pkg.description, 'package.json');
  });

  test('three marketplaces use name heyfleet, tagline descriptions, and package.json\'s version where versioned', () => {
    const { version } = readRepoJson('package.json');
    const claudeMp = readRepoJson('.claude-plugin/marketplace.json');
    assert.equal(claudeMp.name, 'heyfleet');
    assert.equal(claudeMp.plugins?.length, 1);
    assert.equal(claudeMp.plugins[0].name, 'heyfleet');
    assertMarketplaceVersions(claudeMp, version, '.claude-plugin/marketplace.json');
    assertValidDescription(claudeMp.plugins[0].description, '.claude-plugin/marketplace.json plugins[0]');

    const agentsMp = readRepoJson('.agents/plugins/marketplace.json');
    assert.equal(agentsMp.name, 'heyfleet');
    assert.equal(agentsMp.plugins?.length, 1);
    assert.equal(agentsMp.plugins[0].name, 'heyfleet');
    assertMarketplaceVersions(agentsMp, version, '.agents/plugins/marketplace.json');

    const ghMp = readRepoJson('.github/plugin/marketplace.json');
    assert.equal(ghMp.name, 'heyfleet');
    assertMarketplaceVersions(ghMp, version, '.github/plugin/marketplace.json');
    assert.equal(ghMp.metadata?.version, version, '.github/plugin/marketplace.json metadata.version');
    assertValidDescription(ghMp.metadata?.description, '.github/plugin/marketplace.json metadata', { requireRouting: false });
    assert.equal(ghMp.plugins?.length, 1);
    assert.equal(ghMp.plugins[0].name, 'heyfleet');
    assert.equal(ghMp.plugins[0].version, version, '.github/plugin/marketplace.json plugins[0].version');
    assertValidDescription(ghMp.plugins[0].description, '.github/plugin/marketplace.json plugins[0]');
  });

  test('five plugin manifests use name heyfleet, package.json\'s version, and tagline descriptions (Orca: its own text) without claiming Orca is the centre', () => {
    const { version } = readRepoJson('package.json');
    const manifests = [
      'plugins/claude-code/.claude-plugin/plugin.json',
      'plugins/codex/plugin.json',
      'plugins/copilot/plugin.json',
      'plugins/antigravity/plugin.json',
      ORCA_MANIFEST,
    ];
    for (const rel of manifests) {
      const m = readRepoJson(rel);
      if (rel === ORCA_MANIFEST) {
        assert.equal(m.id, 'heyfleet', `${rel}: id`);
        // The name that people read, with a capital since 2026-12-23. The id has none.
        assert.equal(m.name, 'Heyfleet', `${rel}: name`);
      } else {
        assert.equal(m.name, 'heyfleet', `${rel}: name`);
      }
      assert.equal(m.version, version, `${rel}: version`);
      assertValidDescription(m.description, rel);
    }
  });

  test('Orca README registers tool server as heyfleet-orca while Orca MCP server itself reports name heyfleet', async (t) => {
    const orcaReadme = readRepo('plugins/orca/README.md');
    assert.match(
      orcaReadme,
      /orca bot tools add\b[^\n]*--name\s+heyfleet-orca\b/,
      'plugins/orca/README.md must register bot tools with --name heyfleet-orca',
    );
    assert.match(
      orcaReadme,
      /orca bot tools rm\s+heyfleet-orca\b/,
      'plugins/orca/README.md must remove bot tools with heyfleet-orca',
    );
    assert.doesNotMatch(
      orcaReadme,
      /orca bot tools add\b[^\n]*--name\s+heyfleet(?!-orca)\b/,
      'plugins/orca/README.md must not register bot tools under bare heyfleet',
    );
    assert.doesNotMatch(
      orcaReadme,
      /orca bot tools rm\s+heyfleet(?!-orca)\b/,
      'plugins/orca/README.md must not remove bot tools under bare heyfleet',
    );

    const s = scratch(t, 'issue164-orca-name-');
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const { orca } = fakeOrca();
    const serverDone = startOrcaToolServer({ home, env: envWithoutOrca(), orca, input, output });
    try {
      const init = await client.initialize();
      assert.equal(init.result?.serverInfo?.name, 'heyfleet', 'plugins/orca/bin/server.js MCP serverInfo.name is heyfleet');
    } finally {
      client.end();
      await serverDone;
    }
  });

  test('README.md keeps the Google section short: gcloud login, project, Pub/Sub, two topics (31d retention), no gcloud billing, one short billing note', () => {
    const readme = readRepo('README.md');
    assert.match(readme, /\bgcloud auth login\b/, 'README.md mentions gcloud auth login');
    assert.match(readme, /\bproject\b/i, 'README.md mentions a Google Cloud project');
    assert.match(readme, /\bgcloud services enable pubsub\.googleapis\.com\b/, 'README.md enables Pub/Sub API');
    assert.match(readme, /\bgcloud pubsub topics create messages\b/, 'README.md creates messages topic');
    assert.match(
      readme,
      /\bgcloud pubsub topics create directory\b[^\n]*--message-retention-duration=31d/,
      'README.md creates directory topic with 31d retention',
    );
    const lines = readme.split(/\r?\n/);
    const gcloudBillingLines = lines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => /\bgcloud\s+billing\b/i.test(line))
      .map(({ num, line }) => `README.md:${num}: ${line.trim()}`);
    assert.deepEqual(gcloudBillingLines, [], 'README.md must not include gcloud billing commands');

    const billingLines = lines.filter((line) => /\bbilling\b/i.test(line));
    assert.ok(billingLines.length >= 1, 'README.md keeps a short sentence noting Google may ask for a billing account');
    assert.ok(
      billingLines.length <= 2,
      `README.md should keep billing to one short note, found ${billingLines.length} lines:\n${billingLines.join('\n')}`,
    );
  });

  test('Antigravity server key is heyfleet (heyfleet_heyfleet), PreToolUse hook handles both spellings while rejecting stale heyfleet_msg and friends, and longest tool name stays <= 64 chars', async (t) => {
    const manifest = readRepoJson('plugins/antigravity/plugin.json');
    const mcp = readRepoJson('plugins/antigravity/mcp_config.json');
    assert.equal(manifest.name, 'heyfleet');
    assert.deepEqual(
      Object.keys(mcp.mcpServers ?? {}),
      ['heyfleet'],
      'plugins/antigravity/mcp_config.json must define a single server named heyfleet',
    );
    assert.equal(ANTIGRAVITY_PLUGIN_NAME, 'heyfleet');
    assert.equal(ANTIGRAVITY_SERVER_NAME, 'heyfleet');
    assert.equal(ANTIGRAVITY_FULL_SERVER_NAME, 'heyfleet_heyfleet');

    const longestFullName = 'mcp_heyfleet_heyfleet_friends';
    assert.ok(longestFullName.length <= 64, `${longestFullName} (${longestFullName.length} chars) <= 64`);
    for (const tool of ['whoami', 'send', 'inbox', 'friends']) {
      const fullName = `mcp_${manifest.name}_heyfleet_${tool}`;
      assert.ok(fullName.length <= 64, `${fullName} (${fullName.length} chars) <= 64`);
    }

    const s = scratch(t, 'issue164-agy-hook-');
    const home = path.join(s.dir, 'home');
    await populateHarnessData(path.join(home, '.heyfleet', 'antigravity'), 'antigravity', 'conv-1');
    const env = envWithoutOrca();

    // 1. Lazy call_mcp_tool on heyfleet_heyfleet accepts whoami, send, inbox.
    for (const [toolName, args] of [
      ['whoami', { name: 'kq' }],
      ['send', { to: 'owner/mac-a/claude-code/kq', body: 'hi' }],
      ['inbox', {}],
    ]) {
      const out = antigravityTicketFor({
        input: antigravityLazyToolInput({ conversationId: 'conv-1', serverName: 'heyfleet_heyfleet', toolName, args }),
        env,
        home,
      });
      assert.notEqual(out, '', `lazy ${toolName} on heyfleet_heyfleet must auto-approve`);
      const parsed = JSON.parse(out);
      assert.equal(parsed.decision, 'auto_approve');
      assert.match(String(parsed.overwrite?.Arguments?.chat_ticket), HEX32);
      const { chat_ticket, ...rest } = parsed.overwrite.Arguments;
      assert.deepEqual(rest, args, `lazy ${toolName} preserves caller arguments`);
    }

    // 2. Eager mcp_heyfleet_heyfleet_{whoami,send,inbox} accepts all three.
    for (const tool of ['whoami', 'send', 'inbox']) {
      const name = `mcp_heyfleet_heyfleet_${tool}`;
      const out = antigravityTicketFor({
        input: antigravityEagerToolInput({ conversationId: 'conv-1', name, args: {} }),
        env,
        home,
      });
      assert.notEqual(out, '', `eager ${name} must auto-approve`);
      const parsed = JSON.parse(out);
      assert.equal(parsed.decision, 'auto_approve');
      assert.match(String(parsed.overwrite?.chat_ticket), HEX32);
    }

    // 3. Rejects friends (both spellings) and stale heyfleet_msg (both spellings).
    const rejected = [
      ['friends lazy', antigravityLazyToolInput({ conversationId: 'conv-1', serverName: 'heyfleet_heyfleet', toolName: 'friends', args: { action: 'list' } })],
      ['friends eager', antigravityEagerToolInput({ conversationId: 'conv-1', name: 'mcp_heyfleet_heyfleet_friends', args: { action: 'list' } })],
      ['stale lazy heyfleet_msg whoami', antigravityLazyToolInput({ conversationId: 'conv-1', serverName: 'heyfleet_msg', toolName: 'whoami', args: {} })],
      ['stale lazy heyfleet_msg send', antigravityLazyToolInput({ conversationId: 'conv-1', serverName: 'heyfleet_msg', toolName: 'send', args: {} })],
      ['stale lazy heyfleet_msg inbox', antigravityLazyToolInput({ conversationId: 'conv-1', serverName: 'heyfleet_msg', toolName: 'inbox', args: {} })],
      ['stale eager mcp_heyfleet_msg_whoami', antigravityEagerToolInput({ conversationId: 'conv-1', name: 'mcp_heyfleet_msg_whoami', args: {} })],
      ['stale eager mcp_heyfleet_msg_send', antigravityEagerToolInput({ conversationId: 'conv-1', name: 'mcp_heyfleet_msg_send', args: {} })],
      ['stale eager mcp_heyfleet_msg_inbox', antigravityEagerToolInput({ conversationId: 'conv-1', name: 'mcp_heyfleet_msg_inbox', args: {} })],
    ];
    for (const [label, input] of rejected) {
      assert.equal(antigravityTicketFor({ input, env, home }), '', `${label} must be rejected`);
    }
  });
});
