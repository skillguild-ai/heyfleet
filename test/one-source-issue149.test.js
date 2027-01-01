// Tests that duplicated values and setup have one source.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from '../scripts/build.js';
import * as toolServer from '../core/tool-server.js';
import * as pubsubMod from '../core/pubsub.js';
import * as chats from '../core/chats.js';
import * as lease from '../core/lease.js';
import { openStore } from '../core/store.js';
import { loadOrCreateIdentity, IDENTITY_FILE } from '../core/identity.js';
import { idText } from '../core/friends.js';
import { friendCode } from '../core/friend-code.js';
import { makeCard, storeCard, recordPublishedCard, cardKeys } from '../core/directory.js';
import { setChat, issueTicket } from '../core/chats.js';
import { runToolServer as runClaudeToolServer, CHAT_KEY as CLAUDE_PLUGIN_CHAT_KEY } from '../plugins/claude-code/lib/plugin.js';
import { startCodexToolServer } from '../plugins/codex/scripts/server.js';
import { startCopilotToolServer } from '../plugins/copilot/scripts/server.js';
import { startAntigravityToolServer } from '../plugins/antigravity/scripts/server.js';
import { startAntigravityMailroom } from '../plugins/antigravity/sidecars/mailroom/main.js';
import { startOrcaToolServer } from '../plugins/orca/bin/server.js';
import { startOrcaMailroom } from '../plugins/orca/bin/mailroom.js';
import * as copilotGate from '../plugins/copilot/scripts/gate.js';
import * as copilotWaker from '../core/copilot-waker.js';
import * as copilotApp from '../core/copilot-app.js';
import { mcpStreams, mcpClient } from './core/helpers/mcp-client.js';
import { fakeGoogle } from './core/helpers/google.js';
import { B, ACCOUNT_A, certs } from './core/helpers/messages.js';
import { befriendOn, notices as noticeRows } from './core/helpers/peers.js';
import { APP_LS } from './plugins/antigravity/helpers.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.js');
const CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex';
const COPILOT_APP_BIN = '/Applications/GitHub Copilot.app/Contents/MacOS/github';
const MANIFEST_REL_PATHS = ['plugin.json', '.claude-plugin/plugin.json', 'orca-plugin.json'];

const TOKENS = {
  async idToken() {
    throw new Error('no live Google token in unit test');
  },
  async accessToken() {
    throw new Error('no live Google token in unit test');
  },
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const PKG_VERSION = readJson(path.join(REPO_ROOT, 'package.json')).version;

// A folder in the system's temp folder, outside the repository, so that a
// plugin copy in it finds no package.json or node_modules above it. It goes
// when the test ends, but only after every after-hook that the test registers
// later: node:test runs its after-hooks in the order they were registered, so
// a store or server closed in one of those was still open when the folder
// went, which Windows refuses (2027-01-01). So those later hooks run inside
// this one, in their order; one that throws stops none of the others, and its
// error fails the test once the folder is gone.
function makeTempDir(t, prefix = 'issue149-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const later = [];
  const after = t.after;
  t.after = (fn) => {
    later.push(fn);
  };
  after.call(t, async function removeLast(...args) {
    const errors = [];
    for (const fn of later) {
      try {
        await Reflect.apply(fn, this, args);
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'after-hooks failed');
  });
  return dir;
}

function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function readTree(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else out[childRel] = fs.readFileSync(childAbs);
    }
  };
  walk(dir, '');
  return out;
}

// Moves the test's clock, a small step and a turn of the event loop at a time,
// until done() says yes (2027-01-01). The tool servers and mailrooms here run in
// this process, over a store and a fake Google, and wait on timers only, so what
// is due has run by the next turn, however busy the machine is. One that never
// gets there fails here, by assertion, after a set number of steps.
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
  Promise.resolve(promise).then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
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

async function initServerVersion(t, startFn) {
  const { input, output } = mcpStreams();
  const client = clockedClient(t, input, output);
  const server = await startFn({ input, output });
  let reply;
  try {
    reply = await client.initialize();
  } finally {
    // Closed here, whether initialize answered or not, so that each server
    // has closed before the test starts the next one in the same folder.
    client.end();
    await gives(t, server.closed, 'tool server closed').catch(() => {});
  }
  assert.equal(reply.error, undefined, `initialize error: ${JSON.stringify(reply.error)}`);
  return { server, client, reply, version: reply.result?.serverInfo?.version };
}

// ============================================================ 1. Version sync & manifest agreement

describe('version source in scripts/build.js and repo manifests', () => {
  test('build(root) syncs package.json version into all plugin manifest shapes and .github/plugin/marketplace.json, idempotently, leaving core/ untouched', (t) => {
    const root = makeTempDir(t, 'issue149-build-sync-');
    writeTree(root, {
      'package.json': `${JSON.stringify({ name: 'fixture', version: '2.3.4' }, null, 2)}\n`,
      'core/index.js': 'export const ok = true;\n',
      'plugins/p-root/plugin.json': `${JSON.stringify({ name: 'p-root', version: '0.1.0', description: 'root manifest' }, null, 2)}\n`,
      'plugins/p-claude/.claude-plugin/plugin.json': `${JSON.stringify({ name: 'p-claude', version: '0.1.0', extra: { keep: 1 } }, null, 2)}\n`,
      'plugins/p-orca/orca-plugin.json': `${JSON.stringify({ manifestVersion: 2, id: 'p-orca', version: '0.1.0' }, null, 2)}\n`,
      'plugins/p-nomanifest/README.md': '# no manifest\n',
      '.github/plugin/marketplace.json': `${JSON.stringify({
        name: 'fixture-market',
        owner: { name: 'owner' },
        metadata: { description: 'desc', version: '0.1.0' },
        plugins: [
          { name: 'a', version: '0.1.0', source: './plugins/p-root' },
          { name: 'b', version: '0.0.1', source: './plugins/p-orca' },
        ],
      }, null, 2)}\n`,
    });

    const coreBefore = readTree(path.join(root, 'core'));
    build(root);

    // Every plugin manifest is synced with 2-space indent and trailing newline.
    for (const [rel, expectedExtra] of [
      ['plugins/p-root/plugin.json', { name: 'p-root', description: 'root manifest' }],
      ['plugins/p-claude/.claude-plugin/plugin.json', { name: 'p-claude', extra: { keep: 1 } }],
      ['plugins/p-orca/orca-plugin.json', { manifestVersion: 2, id: 'p-orca' }],
    ]) {
      const raw = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(raw.endsWith('\n'), `${rel}: trailing newline`);
      const parsed = JSON.parse(raw);
      assert.equal(parsed.version, '2.3.4', `${rel}: version synced`);
      assert.equal(raw, `${JSON.stringify(parsed, null, 2)}\n`, `${rel}: 2-space formatted JSON`);
      for (const [k, v] of Object.entries(expectedExtra)) {
        assert.deepEqual(parsed[k], v, `${rel}: preserves ${k}`);
      }
    }

    // Plugin without manifest still got core/ and did not gain a manifest.
    assert.deepEqual(readTree(path.join(root, 'plugins/p-nomanifest/core')), coreBefore);
    for (const rel of MANIFEST_REL_PATHS) {
      assert.equal(fs.existsSync(path.join(root, 'plugins/p-nomanifest', rel)), false);
    }

    // Marketplace metadata.version and every plugins[*].version are synced.
    const marketRaw = fs.readFileSync(path.join(root, '.github/plugin/marketplace.json'), 'utf8');
    assert.ok(marketRaw.endsWith('\n'), 'marketplace.json: trailing newline');
    const market = JSON.parse(marketRaw);
    assert.equal(market.metadata.version, '2.3.4');
    assert.deepEqual(market.plugins.map((p) => p.version), ['2.3.4', '2.3.4']);
    assert.equal(market.plugins[0].source, './plugins/p-root');
    assert.equal(marketRaw, `${JSON.stringify(market, null, 2)}\n`, 'marketplace.json: 2-space formatted JSON');

    // core/ is untouched.
    assert.deepEqual(readTree(path.join(root, 'core')), coreBefore);

    // Idempotent: second run produces identical tree.
    const afterFirst = readTree(root);
    build(root);
    assert.deepEqual(readTree(root), afterFirst);
  });

  test('build(root) and CLI throw before modifying any manifest or plugin on invalid/missing package.json version or missing core/', (t) => {
    const cases = [
      ['invalid JSON in package.json', '{ not json', true],
      ['missing version in package.json', '{"name":"x"}\n', true],
      ['empty version in package.json', '{"name":"x","version":""}\n', true],
      ['whitespace version in package.json', '{"name":"x","version":"   "}\n', true],
      ['non-string version in package.json', '{"name":"x","version":123}\n', true],
      ['missing core/ with valid package.json', '{"name":"x","version":"9.9.9"}\n', false],
    ];

    for (const [label, pkgText, withCore] of cases) {
      const root = makeTempDir(t, 'issue149-build-err-');
      const files = {
        'package.json': pkgText,
        'plugins/alpha/plugin.json': '{"name":"alpha","version":"0.1.0"}\n',
        'plugins/alpha/core/old.js': 'old\n',
        'plugins/beta/.claude-plugin/plugin.json': '{"name":"beta","version":"0.1.0"}\n',
        'plugins/gamma/orca-plugin.json': '{"id":"gamma","version":"0.1.0"}\n',
        '.github/plugin/marketplace.json': '{"metadata":{"version":"0.1.0"},"plugins":[{"name":"alpha","version":"0.1.0"}]}\n',
      };
      if (withCore) files['core/index.js'] = 'export const x = 1;\n';
      writeTree(root, files);

      const before = readTree(root);
      assert.throws(() => build(root), Error, `${label}: build() must throw`);
      assert.deepEqual(readTree(root), before, `${label}: build() must not modify any file`);

      const cli = spawnSync(process.execPath, [BUILD_SCRIPT, root], { encoding: 'utf8' });
      assert.notEqual(cli.status, 0, `${label}: CLI must exit non-zero`);
      assert.deepEqual(readTree(root), before, `${label}: CLI must not modify any file`);
    }
  });

  test('repo manifest version agreement: every plugin under plugins/ and .github/plugin/marketplace.json match package.json', () => {
    assert.equal(typeof PKG_VERSION, 'string');
    assert.ok(PKG_VERSION.trim().length > 0 && PKG_VERSION !== '0.0.0', `package.json version must be real, got ${PKG_VERSION}`);

    const pluginsDir = path.join(REPO_ROOT, 'plugins');
    const pluginDirs = fs
      .readdirSync(pluginsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    assert.ok(pluginDirs.length > 0, 'plugins/ must contain plugin directories');

    for (const name of pluginDirs) {
      const found = MANIFEST_REL_PATHS.filter((rel) => fs.existsSync(path.join(pluginsDir, name, rel)));
      assert.equal(found.length, 1, `plugins/${name} must have exactly one manifest among ${MANIFEST_REL_PATHS.join(', ')}, found: ${found.join(', ')}`);
      const manifest = readJson(path.join(pluginsDir, name, found[0]));
      assert.equal(manifest.version, PKG_VERSION, `plugins/${name}/${found[0]} version must equal package.json (${PKG_VERSION})`);
    }

    const market = readJson(path.join(REPO_ROOT, '.github/plugin/marketplace.json'));
    assert.equal(market.metadata?.version, PKG_VERSION, 'marketplace.json metadata.version must equal package.json');
    assert.ok(Array.isArray(market.plugins) && market.plugins.length > 0, 'marketplace.json plugins must be non-empty');
    for (const entry of market.plugins) {
      assert.equal(entry.version, PKG_VERSION, `marketplace.json plugin ${entry.name} version must equal package.json`);
    }
  });
});

// ============================================================ 2. Tool server MCP initialize version

describe('all five tool servers report manifest/package version on initialize', () => {
  test('all five tool servers in-repo report package.json version (ON and OFF where gated)', { timeout: 120_000 }, async (t) => {
    const emptyHome = makeTempDir(t, 'issue149-empty-home-');
    const fakeOrca = async () => ({ ok: true, result: { worktrees: [] } });

    const cases = [
      ['claude-code ON', ({ input, output }) => runClaudeToolServer({ env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, home: emptyHome, input, output })],
      ['claude-code OFF', ({ input, output }) => runClaudeToolServer({ env: {}, home: emptyHome, input, output })],
      ['codex ON', ({ input, output }) => startCodexToolServer({ env: {}, parentExecutable: CODEX_APP_BIN, home: emptyHome, input, output })],
      ['codex OFF', ({ input, output }) => startCodexToolServer({ env: {}, parentExecutable: '/usr/bin/node', home: emptyHome, input, output })],
      ['copilot ON', ({ input, output }) => startCopilotToolServer({ env: {}, gate: () => true, home: emptyHome, input, output })],
      ['copilot OFF', ({ input, output }) => startCopilotToolServer({ env: {}, gate: () => false, home: emptyHome, input, output })],
      ['antigravity ON', ({ input, output }) => startAntigravityToolServer({ env: {}, parentExecutable: APP_LS, home: emptyHome, input, output })],
      ['antigravity OFF', ({ input, output }) => startAntigravityToolServer({ env: {}, parentExecutable: '/usr/bin/node', home: emptyHome, input, output })],
      ['orca ON', ({ input, output }) => startOrcaToolServer({ env: { PATH: '/usr/bin:/bin' }, home: emptyHome, orca: fakeOrca, input, output })],
    ];

    for (const [label, startFn] of cases) {
      await t.test(label, async (st) => {
        st.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
        const { version } = await initServerVersion(st, startFn);
        assert.notEqual(version, '0.0.0', `${label}: must not report 0.0.0`);
        assert.equal(version, PKG_VERSION, `${label}: serverInfo.version must match package.json`);
      });
    }
  });

  test('isolated standalone copies of all five plugins (no package.json beside or above) report their own manifest version', { timeout: 120_000 }, async (t) => {
    const emptyHome = makeTempDir(t, 'issue149-isolated-home-');
    const fakeOrca = async () => ({ ok: true, result: { worktrees: [] } });
    const SENTINEL = '9.8.7-test.1';

    const specs = [
      {
        name: 'claude-code',
        manifestRel: '.claude-plugin/plugin.json',
        entryRel: 'lib/plugin.js',
        exportName: 'runToolServer',
        modes: [
          ['ON', (fn, io) => fn({ env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, home: emptyHome, ...io })],
          ['OFF', (fn, io) => fn({ env: {}, home: emptyHome, ...io })],
        ],
      },
      {
        name: 'codex',
        manifestRel: 'plugin.json',
        entryRel: 'scripts/server.js',
        exportName: 'startCodexToolServer',
        modes: [
          ['ON', (fn, io) => fn({ env: {}, parentExecutable: CODEX_APP_BIN, home: emptyHome, ...io })],
          ['OFF', (fn, io) => fn({ env: {}, parentExecutable: '/usr/bin/node', home: emptyHome, ...io })],
        ],
      },
      {
        name: 'copilot',
        manifestRel: 'plugin.json',
        entryRel: 'scripts/server.js',
        exportName: 'startCopilotToolServer',
        modes: [
          ['ON', (fn, io) => fn({ env: {}, gate: () => true, home: emptyHome, ...io })],
          ['OFF', (fn, io) => fn({ env: {}, gate: () => false, home: emptyHome, ...io })],
        ],
      },
      {
        name: 'antigravity',
        manifestRel: 'plugin.json',
        entryRel: 'scripts/server.js',
        exportName: 'startAntigravityToolServer',
        modes: [
          ['ON', (fn, io) => fn({ env: {}, parentExecutable: APP_LS, home: emptyHome, ...io })],
          ['OFF', (fn, io) => fn({ env: {}, parentExecutable: '/usr/bin/node', home: emptyHome, ...io })],
        ],
      },
      {
        name: 'orca',
        manifestRel: 'orca-plugin.json',
        entryRel: 'bin/server.js',
        exportName: 'startOrcaToolServer',
        modes: [
          ['ON', (fn, io) => fn({ env: { PATH: '/usr/bin:/bin' }, home: emptyHome, orca: fakeOrca, ...io })],
        ],
      },
    ];

    for (const spec of specs) {
      await t.test(`standalone ${spec.name} (${spec.manifestRel})`, async (st) => {
        st.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
        const isoRoot = makeTempDir(st, `issue149-iso-${spec.name}-`);
        const copyDir = path.join(isoRoot, spec.name);
        fs.cpSync(path.join(REPO_ROOT, 'plugins', spec.name), copyDir, { recursive: true });

        // Guard: no package.json inside copy or its parent directory.
        assert.equal(fs.existsSync(path.join(copyDir, 'package.json')), false, 'copy must not have package.json');
        assert.equal(fs.existsSync(path.join(isoRoot, 'package.json')), false, 'parent must not have package.json');

        // Give the isolated copy a distinct version so we prove it reads its own manifest, not repo package.json or a hardcoded string.
        const manifestFile = path.join(copyDir, spec.manifestRel);
        const manifest = readJson(manifestFile);
        manifest.version = SENTINEL;
        fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

        const mod = await import(pathToFileURL(path.join(copyDir, spec.entryRel)).href);
        const fn = mod[spec.exportName];
        assert.equal(typeof fn, 'function', `${spec.name}: exported ${spec.exportName}`);

        for (const [modeLabel, invoke] of spec.modes) {
          const { version } = await initServerVersion(st, (io) => invoke(fn, io));
          assert.equal(version, SENTINEL, `standalone ${spec.name} (${modeLabel}): must report copied manifest version`);
        }
      });
    }
  });
});

// ============================================================ 3. core/tool-server.js shared setup helpers & main-parity behaviour

describe('core/tool-server.js shared setup helpers and main-parity behaviour', () => {
  test('core/tool-server.js exports STORE_FILE, ERROR_STATUSES, and packageVersion(baseUrl)', (t) => {
    assert.equal(toolServer.STORE_FILE, 'store.db');
    assert.ok(toolServer.ERROR_STATUSES instanceof Set, 'ERROR_STATUSES must be a Set');
    // 'failed' since 2026-12-25: a friends connect in which a pair failed is an error, as heyfleet connect exits 1.
    assert.deepEqual([...toolServer.ERROR_STATUSES].sort(), ['failed', 'not-sent', 'refused']);

    assert.equal(typeof toolServer.packageVersion, 'function', 'packageVersion must be exported');
    assert.equal(toolServer.packageVersion(), PKG_VERSION, 'default baseUrl reads repo package.json');

    // Reads each supported manifest path relative to baseUrl (one level up from sub/mod.js).
    for (const [rel, expected] of [
      ['plugin.json', '4.1.0'],
      ['.claude-plugin/plugin.json', '4.2.0'],
      ['orca-plugin.json', '4.3.0'],
      ['package.json', '4.4.0'],
    ]) {
      const root = makeTempDir(t, 'issue149-pkgver-');
      writeTree(root, {
        [rel]: `${JSON.stringify({ version: expected })}\n`,
        'sub/mod.js': '// marker\n',
      });
      const baseUrl = pathToFileURL(path.join(root, 'sub/mod.js')).href;
      assert.equal(toolServer.packageVersion(baseUrl), expected, `reads ../${rel}`);
    }

    // Skips invalid/empty manifest and falls through to a valid one.
    const fallbackRoot = makeTempDir(t, 'issue149-pkgver-fb-');
    writeTree(fallbackRoot, {
      'plugin.json': '{"version":"   "}\n',
      'orca-plugin.json': '{not json',
      'package.json': '{"version":"5.0.0"}\n',
      'sub/mod.js': '// marker\n',
    });
    assert.equal(
      toolServer.packageVersion(pathToFileURL(path.join(fallbackRoot, 'sub/mod.js')).href),
      '5.0.0',
      'falls through invalid/empty manifests to next readable valid version',
    );

    // Returns '0.0.0' when no manifest has a valid non-empty string version.
    const emptyRoot = makeTempDir(t, 'issue149-pkgver-none-');
    writeTree(emptyRoot, { 'sub/mod.js': '// marker\n' });
    assert.equal(toolServer.packageVersion(pathToFileURL(path.join(emptyRoot, 'sub/mod.js')).href), '0.0.0');
  });

  test('core/tool-server.js readSetupConfig(dir) and readSetup(dir) preserve config.robot ?? null and split identity loading', (t) => {
    assert.equal(pubsubMod.normRobot, undefined, 'core/pubsub.js must not export normRobot');
    assert.equal(typeof toolServer.readSetupConfig, 'function', 'readSetupConfig must be exported');
    assert.equal(typeof toolServer.readSetup, 'function', 'readSetup must be exported');

    // Missing directory or missing either file -> null for both.
    const base = makeTempDir(t, 'issue149-readsetup-');
    assert.equal(toolServer.readSetupConfig(path.join(base, 'absent')), null);
    assert.equal(toolServer.readSetup(path.join(base, 'absent')), null);

    const onlyId = path.join(base, 'only-id');
    loadOrCreateIdentity(onlyId);
    assert.equal(toolServer.readSetupConfig(onlyId), null, 'readSetupConfig: missing config.json -> null');
    assert.equal(toolServer.readSetup(onlyId), null, 'readSetup: missing config.json -> null');

    const onlyCfg = path.join(base, 'only-cfg');
    fs.mkdirSync(onlyCfg, { recursive: true });
    fs.writeFileSync(path.join(onlyCfg, 'config.json'), '{"v":1,"person":"owner","machine":"mac","project":"p","account":"a@b"}\n');
    assert.equal(toolServer.readSetupConfig(onlyCfg), null, 'readSetupConfig: missing identity.json -> null');
    assert.equal(toolServer.readSetup(onlyCfg), null, 'readSetup: missing identity.json -> null');

    // Valid setup with real robot string.
    const validRobot = path.join(base, 'valid-robot');
    const created = loadOrCreateIdentity(validRobot);
    const id = idText(created.id);
    const robotEmail = 'mac-bot@proj.iam.gserviceaccount.com';
    const cfg = { v: 1, harness: 'antigravity', person: 'owner', machine: 'mac-a', project: 'proj', account: ACCOUNT_A, robot: robotEmail };
    fs.writeFileSync(path.join(validRobot, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`);

    const setupCfg = toolServer.readSetupConfig(validRobot);
    assert.deepEqual(setupCfg, { config: cfg, robot: robotEmail });

    const setup = toolServer.readSetup(validRobot);
    assert.ok(setup !== null && typeof setup === 'object');
    assert.deepEqual(setup.config, cfg);
    assert.equal(idText(setup.identity.id), id);
    assert.equal(setup.robot, robotEmail);
    assert.equal(setup.inboxSubscription, `inbox-${id}`);
    assert.equal(setup.directorySubscription, `dir-${id}`);
    assert.match(setup.inboxSubscription, /^inbox-[a-z2-7]{26}$/);
    assert.match(setup.directorySubscription, /^dir-[a-z2-7]{26}$/);

    // Preserves config.robot ?? null without normalizing "", blanks, or {} to null.
    for (const [label, robotField, expectedRobot] of [
      ['missing', undefined, null],
      ['null', null, null],
      ['empty string', '', ''],
      ['whitespace only', '  \t\n ', '  \t\n '],
      ['object', {}, {}],
    ]) {
      const dir = path.join(base, `robot-${label.replace(/\s+/g, '-')}`);
      loadOrCreateIdentity(dir);
      const c = { v: 1, person: 'owner', machine: 'mac-a', project: 'proj', account: ACCOUNT_A };
      if (robotField !== undefined) c.robot = robotField;
      fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(c)}\n`);
      assert.deepEqual(toolServer.readSetupConfig(dir).robot, expectedRobot, `readSetupConfig preserves robot (${label})`);
      assert.deepEqual(toolServer.readSetup(dir).robot, expectedRobot, `readSetup preserves robot (${label})`);
    }

    // Damaged identity.json: readSetupConfig does NOT load identity.json; readSetup throws.
    for (const [label, badContent] of [
      ['truncated JSON', '{ truncated'],
      ['missing key fields', '{"v":1}'],
    ]) {
      const dir = path.join(base, `bad-id-${label.replace(/\s+/g, '-')}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, IDENTITY_FILE), badContent);
      fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(cfg)}\n`);
      assert.deepEqual(
        toolServer.readSetupConfig(dir),
        { config: cfg, robot: robotEmail },
        `readSetupConfig must not throw on damaged identity.json (${label})`,
      );
      assert.throws(() => toolServer.readSetup(dir), `readSetup must throw on damaged identity.json (${label})`);
    }

    // Damaged config.json throws in both.
    const badCfgDir = path.join(base, 'bad-cfg');
    loadOrCreateIdentity(badCfgDir);
    fs.writeFileSync(path.join(badCfgDir, 'config.json'), '{ broken');
    assert.throws(() => toolServer.readSetupConfig(badCfgDir), 'readSetupConfig throws on damaged config.json');
    assert.throws(() => toolServer.readSetup(badCfgDir), 'readSetup throws on damaged config.json');
  });

  test('core/tool-server.js chatsLog(dir) appends newline-terminated lines with 0600 mode and swallows missing-dir errors', (t) => {
    assert.equal(typeof toolServer.chatsLog, 'function', 'chatsLog must be exported');

    const dir = makeTempDir(t, 'issue149-chatslog-');
    const log = toolServer.chatsLog(dir);
    assert.equal(typeof log, 'function');
    log('2026-12-22T00:00:00.000Z kq/home moved from chat a to chat b');
    log('second line');

    const logFile = path.join(dir, 'chats.log');
    assert.equal(
      fs.readFileSync(logFile, 'utf8'),
      '2026-12-22T00:00:00.000Z kq/home moved from chat a to chat b\nsecond line\n',
    );
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(logFile).mode & 0o777, 0o600, 'chats.log mode must be 0600 on POSIX');
    }

    const missingDir = path.join(dir, 'does-not-exist');
    const missingLog = toolServer.chatsLog(missingDir);
    assert.doesNotThrow(() => missingLog('ignored'));
    assert.equal(fs.existsSync(missingDir), false, 'must not create missing dir');
  });

  test('open server/mailroom stops (standby) when config.robot changes from null to "", blanks, or {} across all five harnesses', { timeout: 120_000 }, async (t) => {
    const PROJECT = 'heyfleet-test';
    const B_KQ = 'owner/mac-b/codex/kq';
    const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 80, minEmptyGapMs: 10 };
    const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

    function setupHarnessHome(st, harness) {
      const home = makeTempDir(st, `issue149-robot-${harness}-`);
      const dir = path.join(home, '.heyfleet', harness);
      const identity = loadOrCreateIdentity(dir);
      const id = idText(identity.id);
      const address = `owner/mac-a/${harness}`;
      const code = friendCode({ id: identity.id, ...cardKeys(identity) });
      const config = {
        v: 1,
        harness,
        person: 'owner',
        machine: 'mac-a',
        project: PROJECT,
        account: ACCOUNT_A,
        robot: null,
        fallback: 'main',
      };
      fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

      // Pre-seed a fresh own card so startup does not publish to Pub/Sub.
      const store = openStore(path.join(dir, 'store.db'));
      try {
        storeCard(store, makeCard({ identity, address, account: ACCOUNT_A, now: Date.now() }).card);
        recordPublishedCard(store, { project: PROJECT, address, account: ACCOUNT_A, code });
      } finally {
        store.close();
      }
      return { home, dir, identity, id, address, config };
    }

    function setRobot(dir, config, nextRobot) {
      fs.writeFileSync(
        path.join(dir, 'config.json'),
        `${JSON.stringify({ ...config, robot: nextRobot }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }

    const transitions = [
      ['empty string', ''],
      ['blanks', '   '],
      ['object', {}],
    ];

    const harnesses = [
      {
        name: 'codex',
        kind: 'tool-server',
        start: ({ home, pubsub, input, output, mailroom }) =>
          startCodexToolServer({
            home,
            env: {},
            parentExecutable: CODEX_APP_BIN,
            input,
            output,
            pubsub,
            tokens: TOKENS,
            certs,
            queue: async () => ({ ok: true }),
            wakeEveryMs: 60_000,
            submitTimeoutMs: 250,
            mailroom,
          }),
      },
      {
        name: 'claude-code',
        kind: 'tool-server',
        start: ({ home, pubsub, input, output, mailroom }) =>
          runClaudeToolServer({
            home,
            env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
            input,
            output,
            pubsub,
            tokens: TOKENS,
            certs,
            submitTimeoutMs: 250,
            mailroom,
          }),
      },
      {
        name: 'copilot',
        kind: 'tool-server',
        start: ({ home, pubsub, input, output, mailroom }) =>
          startCopilotToolServer({
            home,
            env: {},
            gate: () => true,
            input,
            output,
            pubsub,
            tokens: TOKENS,
            certs,
            send: async () => ({ ok: true }),
            ready: async () => true,
            wakeEveryMs: 60_000,
            submitTimeoutMs: 250,
            mailroom,
          }),
      },
      {
        name: 'antigravity',
        kind: 'mailroom',
        start: ({ home, pubsub, mailroom }) =>
          startAntigravityMailroom({
            home,
            env: {},
            pubsub,
            tokens: TOKENS,
            certs,
            checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
            sendMessage: async () => true,
            log: () => {},
            mailroom,
          }),
      },
      {
        name: 'orca',
        kind: 'mailroom',
        start: ({ home, pubsub, mailroom }) =>
          startOrcaMailroom({
            home,
            orcaBin: '/usr/bin/true',
            orca: async () => ({ ok: true, result: { worktrees: [] } }),
            openTerminal: async () => ({ terminalId: 't1' }),
            closeTerminal: async () => {},
            pubsub,
            tokens: TOKENS,
            certs,
            log: () => {},
            mailroom,
          }),
      },
    ];

    // One case after another: each moves its own clock.
    for (const h of harnesses) {
      for (const [label, nextRobot] of transitions) {
        await t.test(`${h.name}: robot null -> ${label}`, async (st) => {
          // Every wait of the server or mailroom, its standby round and its
          // waker among them, and the age of its lease, is on this clock.
          st.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
          const me = setupHarnessHome(st, h.name);
          const google = fakeGoogle({ emptyWaitMs: 10 });
          google.addSubscription(`inbox-${me.id}`);
          google.addSubscription(`dir-${me.id}`);
          const pubsub = google.client(`robot-${h.name}-${label}`);
          let state = null;
          const states = [];
          const errors = [];
          const mailroom = {
            ...FAST,
            onState: (next) => {
              state = next;
              states.push(next);
            },
            onError: (e) => errors.push(e),
          };

          const checkStore = openStore(path.join(me.dir, 'store.db'));
          st.after(() => checkStore.close());
          befriendOn(checkStore, me.identity, B);

          let client = null;
          if (h.kind === 'tool-server') {
            const { input, output } = mcpStreams();
            client = mcpClient(input, output, { timeoutMs: null });
            const server = await gives(st, h.start({ home: me.home, pubsub, input, output, mailroom }), `${h.name} start`);
            st.after(async () => {
              client.end();
              await gives(st, server.closed, `${h.name} closed`).catch(() => {});
            });
            await gives(st, client.initialize(), `${h.name} initialize`);
          } else {
            const running = await gives(st, h.start({ home: me.home, pubsub, mailroom }), `${h.name} start`);
            st.after(() => gives(st, running.stop(), `${h.name} stop`).catch(() => {}));
          }

          await onTheClock(st, () => state === 'active', `${h.name} active`);

          if (client) {
            const whoBefore = await gives(st, client.call('whoami', { name: 'kq', chat_ticket: issueTicket(checkStore, { chat: 'c1' }) }), `${h.name} baseline whoami`);
            assert.notEqual(whoBefore.isError, true, `${h.name} baseline whoami`);
          }
          assert.equal(pubsub.publishes.length, 0, `${h.name}: zero publishes before change`);

          setRobot(me.dir, me.config, nextRobot);

          await onTheClock(
            st,
            () => state === 'standby' && errors.some((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED'),
            `${h.name} standby + HEYFLEET_CONFIG_CHANGED after robot -> ${label}`,
            { ms: 2000 },
          );
          await onTheClock(st, () => leaseHolder(checkStore) === null, `${h.name} lease released`, { ms: 2000 });
          const callsAfterStop = pubsub.calls.length;
          const statesAfterStop = states.length;

          if (client) {
            const whoAfter = await gives(st, client.call('whoami', { chat_ticket: issueTicket(checkStore, { chat: 'c1' }) }), `${h.name} whoami`);
            assert.equal(whoAfter.isError, true, `${h.name} whoami must refuse after robot -> ${label}`);
            const sendAfter = await gives(st, client.call('send', {
              to: B_KQ,
              body: 'must be refused after robot change',
              chat_ticket: issueTicket(checkStore, { chat: 'c1' }),
            }), `${h.name} send`);
            assert.equal(sendAfter.isError, true, `${h.name} send must refuse after robot -> ${label}`);
          }

          // Each standby round reads the changed config and says so. Five of
          // them cover more than 120 ms of the test's clock.
          const told = () => errors.filter((e) => e?.code === 'HEYFLEET_CONFIG_CHANGED').length;
          const toldBefore = told();
          await onTheClock(st, () => told() >= toldBefore + 5, `${h.name}: five standby rounds`);
          assert.ok(!states.slice(statesAfterStop).includes('active'), `${h.name}: not active again in any of those rounds`);
          assert.equal(state, 'standby', `${h.name} stays in standby`);
          assert.equal(noticeRows(checkStore).length, 0, `${h.name}: nothing queued in outbox`);
          assert.equal(pubsub.publishes.length, 0, `${h.name}: nothing published`);
          assert.equal(pubsub.calls.length, callsAfterStop, `${h.name}: no Pub/Sub activity after standby`);
        });
      }
    }
  });

  test('startAntigravityToolServer with damaged identity.json still initializes and serves friends list and ticketed inbox while failing whoami', { timeout: 120_000 }, async (t) => {
    for (const [label, badIdentity] of [
      ['truncated JSON', '{ truncated'],
      ['missing key fields', '{"v":1}'],
    ]) {
      await t.test(label, async (st) => {
        st.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
        // Run last added first. This after-hook is registered before the one
        // that removes the folder, so the server and the store close before it.
        const ends = [];
        st.after(async () => {
          for (const end of ends.reverse()) await end();
        });
        const home = makeTempDir(st, 'issue149-agy-badid-');
        const dir = path.join(home, '.heyfleet', 'antigravity');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, IDENTITY_FILE), badIdentity);
        fs.writeFileSync(
          path.join(dir, 'config.json'),
          `${JSON.stringify({ v: 1, harness: 'antigravity', person: 'owner', machine: 'mac-a', project: 'proj', account: ACCOUNT_A, robot: null })}\n`,
        );

        const store = openStore(path.join(dir, 'store.db'));
        ends.push(() => store.close());
        setChat(store, { chat: 'conv-1', bot: 'kq' });

        const google = fakeGoogle({ emptyWaitMs: 10 });
        const { input, output } = mcpStreams();
        const client = clockedClient(st, input, output);

        const server = await startAntigravityToolServer({
          home,
          env: {},
          parentExecutable: APP_LS,
          input,
          output,
          pubsub: google.client('agy-badid'),
          tokens: TOKENS,
          certs,
        });
        ends.push(async () => {
          client.end();
          await gives(st, server.closed, 'agy server closed').catch(() => {});
        });

        const initReply = await client.initialize();
        assert.equal(initReply.error, undefined, `initialize succeeded (${label})`);

        const friendsRes = await client.call('friends', { action: 'list' });
        assert.notEqual(friendsRes.isError, true, `friends list succeeds (${label}): ${friendsRes.content.map((c) => c.text).join('')}`);

        const inboxRes = await client.call('inbox', { chat_ticket: issueTicket(store, { chat: 'conv-1' }) });
        assert.notEqual(inboxRes.isError, true, `ticketed inbox succeeds (${label}): ${inboxRes.content.map((c) => c.text).join('')}`);
        const inboxText = inboxRes.content.map((c) => c.text).join('');
        assert.ok(!/not set up/i.test(inboxText), `inbox must not claim not set up (${label}): ${inboxText}`);

        const whoRes = await client.call('whoami', { chat_ticket: issueTicket(store, { chat: 'conv-1' }) });
        assert.equal(whoRes.isError, true, `whoami fails on damaged identity (${label}): ${whoRes.content.map((c) => c.text).join('')}`);
      });
    }
  });
});

// ============================================================ 4. core/chats.js Claude state helpers

describe('core/chats.js shared Claude waiter and chat state helpers', () => {
  test('CLAUDE_WAITER_KEY, writeClaudeWaiter, readClaudeWaiter, clearClaudeWaiter', (t) => {
    assert.equal(typeof chats.CLAUDE_WAITER_KEY, 'function');
    assert.equal(typeof chats.writeClaudeWaiter, 'function');
    assert.equal(typeof chats.readClaudeWaiter, 'function');
    assert.equal(typeof chats.clearClaudeWaiter, 'function');

    assert.equal(chats.CLAUDE_WAITER_KEY('sess-1'), 'claude-code/waiter/sess-1');

    const dir = makeTempDir(t, 'issue149-waiter-');
    const store = openStore(path.join(dir, 'store.db'));
    t.after(() => store.close());

    // Absent -> null.
    assert.equal(chats.readClaudeWaiter(store, 'sess-1'), null);

    // Exact JSON written and read back.
    chats.writeClaudeWaiter(store, 'sess-1', { pid: 1234, until: 1700000000000 });
    assert.equal(store.getState('claude-code/waiter/sess-1'), '{"pid":1234,"until":1700000000000}');
    assert.deepEqual(chats.readClaudeWaiter(store, 'sess-1'), { pid: 1234, until: 1700000000000 });

    // clearClaudeWaiter with non-matching pid does not delete.
    chats.clearClaudeWaiter(store, 'sess-1', 9999);
    assert.deepEqual(chats.readClaudeWaiter(store, 'sess-1'), { pid: 1234, until: 1700000000000 });

    // clearClaudeWaiter with matching pid deletes the key.
    chats.clearClaudeWaiter(store, 'sess-1', 1234);
    assert.equal(store.getState('claude-code/waiter/sess-1'), null);
    assert.equal(chats.readClaudeWaiter(store, 'sess-1'), null);

    // clearClaudeWaiter on absent key does not throw.
    assert.doesNotThrow(() => chats.clearClaudeWaiter(store, 'sess-1', 1234));

    // Older record without `until` or with non-finite `until` -> until: null.
    for (const [label, raw] of [
      ['missing until', '{"pid":4321}'],
      ['null until', '{"pid":4321,"until":null}'],
      ['string until', '{"pid":4321,"until":"1700000000000"}'],
    ]) {
      store.setState(chats.CLAUDE_WAITER_KEY('old'), raw);
      assert.deepEqual(chats.readClaudeWaiter(store, 'old'), { pid: 4321, until: null }, label);
    }

    // Malformed / non-object / non-integer pid -> null.
    for (const raw of ['{bad json', 'null', '123', '"str"', '[]', '{}', '{"pid":1.5,"until":1}', '{"pid":"123","until":1}', '{"pid":null}']) {
      store.setState(chats.CLAUDE_WAITER_KEY('bad'), raw);
      assert.equal(chats.readClaudeWaiter(store, 'bad'), null, `malformed waiter ${raw} -> null`);
    }
  });

  test('CLAUDE_CHAT_KEY, writeClaudeChat, readClaudeChat (and plugins/claude-code CHAT_KEY)', (t) => {
    assert.equal(typeof chats.CLAUDE_CHAT_KEY, 'function');
    assert.equal(typeof chats.writeClaudeChat, 'function');
    assert.equal(typeof chats.readClaudeChat, 'function');

    assert.equal(chats.CLAUDE_CHAT_KEY('sess-2'), 'claude-code/chat/sess-2');
    assert.equal(CLAUDE_PLUGIN_CHAT_KEY('sess-2'), 'claude-code/chat/sess-2');

    const dir = makeTempDir(t, 'issue149-chat-');
    const store = openStore(path.join(dir, 'store.db'));
    t.after(() => store.close());

    // Absent -> null.
    assert.equal(chats.readClaudeChat(store, 'sess-2'), null);

    // Exact JSON written with real local string and read back.
    chats.writeClaudeChat(store, 'sess-2', { pid: 2222, local: 'local_abc123' });
    assert.equal(store.getState('claude-code/chat/sess-2'), '{"pid":2222,"local":"local_abc123"}');
    assert.deepEqual(chats.readClaudeChat(store, 'sess-2'), { pid: 2222, local: 'local_abc123' });

    // Empty / missing / non-string local normalized to null on write.
    for (const [label, payload] of [
      ['empty local', { pid: 2222, local: '' }],
      ['null local', { pid: 2222, local: null }],
      ['omitted local', { pid: 2222 }],
      ['non-string local', { pid: 2222, local: 99 }],
    ]) {
      chats.writeClaudeChat(store, 'norm', payload);
      assert.equal(store.getState('claude-code/chat/norm'), '{"pid":2222,"local":null}', `write ${label}`);
      assert.deepEqual(chats.readClaudeChat(store, 'norm'), { pid: 2222, local: null }, `read ${label}`);
    }

    // Raw string local preserved on read; non-string or missing local becomes null.
    store.setState(chats.CLAUDE_CHAT_KEY('raw-empty'), '{"pid":3333,"local":""}');
    assert.deepEqual(chats.readClaudeChat(store, 'raw-empty'), { pid: 3333, local: '' });
    store.setState(chats.CLAUDE_CHAT_KEY('raw-spaces'), '{"pid":3333,"local":"  host  "}');
    assert.deepEqual(chats.readClaudeChat(store, 'raw-spaces'), { pid: 3333, local: '  host  ' });
    store.setState(chats.CLAUDE_CHAT_KEY('raw-missing'), '{"pid":3333}');
    assert.deepEqual(chats.readClaudeChat(store, 'raw-missing'), { pid: 3333, local: null });
    store.setState(chats.CLAUDE_CHAT_KEY('raw-num'), '{"pid":3333,"local":123}');
    assert.deepEqual(chats.readClaudeChat(store, 'raw-num'), { pid: 3333, local: null });

    // Malformed / non-object / non-integer pid -> null.
    for (const raw of ['{bad json', 'null', '123', '"str"', '[]', '{}', '{"pid":2.5,"local":"a"}', '{"pid":"2222","local":"a"}', '{"pid":null}']) {
      store.setState(chats.CLAUDE_CHAT_KEY('bad'), raw);
      assert.equal(chats.readClaudeChat(store, 'bad'), null, `malformed chat ${raw} -> null`);
    }
  });
});

// ============================================================ 5. core/lease.js defaults

describe('core/lease.js default lease durations', () => {
  test('core/lease.js exports DEFAULT_TAKEOVER_MS (45000) and DEFAULT_RENEW_MS (15000)', () => {
    assert.equal(lease.DEFAULT_TAKEOVER_MS, 45_000);
    assert.equal(lease.DEFAULT_RENEW_MS, 15_000);
  });
});

// ============================================================ 6. Copilot APP_EXECUTABLE & unused Claude config.js

describe('Copilot APP_EXECUTABLE and removal of unused plugins/claude-code/lib/config.js', () => {
  test('plugins/copilot/scripts/gate.js, core/copilot-waker.js and core/copilot-app.js expose the same APP_EXECUTABLE constant', () => {
    assert.equal(copilotGate.APP_EXECUTABLE, COPILOT_APP_BIN);
    assert.equal(copilotWaker.APP_EXECUTABLE, copilotGate.APP_EXECUTABLE);
    assert.equal(copilotApp.APP_EXECUTABLE, copilotGate.APP_EXECUTABLE);
  });

  test('unused plugins/claude-code/lib/config.js is absent', () => {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, 'plugins', 'claude-code', 'lib', 'config.js')),
      false,
      'plugins/claude-code/lib/config.js should be removed',
    );
  });
});

// ============================================================ 7. makeTempDir removes its folder last

// Windows refuses to delete a file that is still open, so a folder removed
// before a later after-hook closed a store or a tool server in it fails there
// (EPERM); macOS and Linux allow it. These tests see the order by events on
// any system (2027-01-01). Their after-hooks run through a stand-in for
// node:test's context that runs them as node:test does: in the order they were
// registered, hooks added while they run at the end, each with the context as
// `this` and as its argument, and no further hook after the first that throws.
// The stand-in lends the real test's mock, so a clock held stays held while
// the hooks run, as node:test keeps it. runHooks() runs them once: every call
// gives the same promise, of { ok: true } or { ok: false, error }.
function standInTest(t) {
  const hooks = [];
  let run = null;
  const stand = {
    after(fn) {
      hooks.push(fn);
    },
    get mock() {
      return t.mock;
    },
  };
  const runHooks = () => {
    run ??= (async () => {
      for (let i = 0; i < hooks.length; i += 1) {
        try {
          await hooks[i].call(stand, stand);
        } catch (error) {
          return { ok: false, error };
        }
      }
      return { ok: true };
    })();
    return run;
  };
  return { t: stand, runHooks, started: () => run !== null };
}

// Runs body({ t, runHooks, letGo, leftover }) with a stand-in `t`, and its
// hooks have run once when this ends, however the body ended, as node:test runs
// after-hooks also after a failed set-up or check: else a store or server left
// open stays open while the folder goes. Before it waits for that run, it calls
// each function given to letGo(fn), so that what the body still holds (a close
// held back) cannot keep the hooks from ending; after it, it removes each
// folder given to leftover(dir) that is still there, as a last resort. The
// body's own error fails the test, with an error of the clean-up after it in an
// AggregateError; an error of the clean-up fails the test alone when the body
// did not run the hooks itself and judge what they gave (2027-01-01).
async function withStandInTest(t, body) {
  const { t: stand, runHooks, started } = standInTest(t);
  const held = [];
  const folders = [];
  let failure = null;
  try {
    await body({ t: stand, runHooks, letGo: (fn) => held.push(fn), leftover: (dir) => folders.push(dir) });
  } catch (error) {
    failure = { error };
  }
  const judged = started();
  for (const release of held) release();
  const out = await runHooks();
  const cleanup = !out.ok && (failure || !judged) ? [out.error] : [];
  for (const dir of folders) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      cleanup.push(error);
    }
  }
  if (failure && cleanup.length > 0) throw new AggregateError([failure.error, ...cleanup], `the test failed, and so did its clean-up: ${failure.error?.message}`);
  if (failure) throw failure.error;
  if (cleanup.length === 1) throw cleanup[0];
  if (cleanup.length > 1) throw new AggregateError(cleanup, 'the clean-up failed');
}

// Whether `dir` is outside `root`, by the path module `p` (path.win32 or
// path.posix): above or beside it, or on another drive, but not in it. On
// Windows the temp folder may be on another drive than the checkout, where
// path.relative gives an absolute path, not one that starts with '..'; and a
// folder in the checkout may have a name that starts with '..' (2027-01-01).
function isOutside(p, root, dir) {
  const rel = p.relative(root, dir);
  return p.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${p.sep}`);
}

const turnOfTheLoop = () => new Promise((resolve) => setImmediate(resolve));

describe('makeTempDir removes its folder only after later after-hooks closed what is in it', () => {
  test('makeTempDir: the check that its folder is outside the repository takes another drive, a folder above and one beside it, and not the repository, a folder in it, or one in it named ..inside, on Windows and POSIX paths', () => {
    const W = 'D:\\a\\heyfleet\\heyfleet';
    const P = '/home/someone/work/heyfleet';
    const rows = [
      ['win32: beside it, on the same drive', path.win32, W, 'D:\\a\\tmp\\issue149-x', true],
      ['win32: on another drive', path.win32, W, 'C:\\Users\\someone\\AppData\\Local\\Temp\\issue149-x', true],
      ['win32: the folder above it', path.win32, W, 'D:\\a\\heyfleet', true],
      ['win32: the repository itself', path.win32, W, W, false],
      ['win32: a folder in it', path.win32, W, `${W}\\.tmp\\issue149-x`, false],
      ['win32: a folder in it named ..inside', path.win32, W, `${W}\\..inside`, false],
      ['posix: beside it', path.posix, P, '/tmp/issue149-x', true],
      ['posix: the folder above it', path.posix, P, '/home/someone/work', true],
      ['posix: beside it, with a name that starts with its name', path.posix, P, `${P}-copy/x`, true],
      ['posix: the repository itself', path.posix, P, P, false],
      ['posix: a folder in it', path.posix, P, `${P}/.tmp/issue149-x`, false],
      ['posix: a folder in it named ..inside', path.posix, P, `${P}/..inside`, false],
    ];
    assert.deepEqual(
      rows.map(([what, p, root, dir]) => [what, isOutside(p, root, dir)]),
      rows.map(([what, , , , outside]) => [what, outside]),
      'each row: whether the folder counts as outside the repository',
    );
  });

  test('makeTempDir: a store in the folder that a later t.after hook closes is closed before the folder is removed, and the folder is made in os.tmpdir(), outside the repository', async (t) => {
    await withStandInTest(t, async ({ t: st, runHooks, leftover }) => {
      const dir = makeTempDir(st, 'issue149-close-store-');
      leftover(dir);
      assert.equal(path.dirname(dir), os.tmpdir(), 'the folder is made in os.tmpdir()');
      assert.ok(path.basename(dir).startsWith('issue149-close-store-'), 'with the prefix given');
      assert.ok(isOutside(path, REPO_ROOT, dir), 'outside the repository');
      const file = path.join(dir, 'store.db');
      const store = openStore(file);
      const events = [];
      st.after(() => {
        store.close();
        events.push(['store closed', fs.existsSync(file)]);
      });
      store.setState('close-order', 'written');

      const out = await runHooks();

      assert.deepEqual(events, [['store closed', true]], 'the store was closed while its file and folder were still there');
      assert.equal(out.ok, true, `the after-hooks ran with no error: ${out.error}`);
      assert.equal(fs.existsSync(dir), false, 'the folder is removed after the hook');
    });
  });

  test('makeTempDir: an async later t.after hook is awaited, and the store it closes is closed, before the folder is removed, with the test\'s clock held and never moved', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
    await withStandInTest(t, async ({ t: st, runHooks, letGo, leftover }) => {
      const dir = makeTempDir(st, 'issue149-close-async-');
      leftover(dir);
      let letClose;
      const mayClose = new Promise((resolve) => { letClose = resolve; });
      letGo(() => letClose());
      const file = path.join(dir, 'store.db');
      const store = openStore(file);
      const events = [];
      st.after(async () => {
        events.push('closing');
        await mayClose; // as a tool server that is still closing
        store.close();
        events.push(['store closed', fs.existsSync(file)]);
      });
      store.setState('close-order', 'written');

      let outcome = null;
      runHooks().then((value) => { outcome = value; });
      for (let i = 0; i < 50; i += 1) await turnOfTheLoop();
      assert.deepEqual({ outcome, events: [...events], folder: fs.existsSync(dir) }, { outcome: null, events: ['closing'], folder: true },
        'while the later hook still closes, the after-hooks have not ended and the folder is still there');

      letClose();
      for (let i = 0; i < 1000 && outcome === null; i += 1) await turnOfTheLoop();
      assert.deepEqual(events, ['closing', ['store closed', true]], 'the store was closed while its file and folder were still there');
      assert.deepEqual(outcome, { ok: true }, 'the after-hooks ended with no error, by turns of the event loop alone, with the clock held');
      assert.equal(fs.existsSync(dir), false, 'the folder is removed after the hook settled');
    });
  });

  test('makeTempDir: a tool server in the folder whose close a later async t.after hook awaits on the test\'s clock has closed before the folder is removed', { timeout: 60_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
    await withStandInTest(t, async ({ t: st, runHooks, leftover }) => {
      const home = makeTempDir(st, 'issue149-close-server-');
      leftover(home);
      const dir = path.join(home, '.heyfleet', 'claude-code');
      const identity = loadOrCreateIdentity(dir);
      const id = idText(identity.id);
      fs.writeFileSync(
        path.join(dir, 'config.json'),
        `${JSON.stringify({ v: 1, harness: 'claude-code', person: 'owner', machine: 'mac-a', project: 'heyfleet-test', account: ACCOUNT_A, robot: null })}\n`,
      );
      const google = fakeGoogle({ emptyWaitMs: 10 });
      google.addSubscription(`inbox-${id}`);
      google.addSubscription(`dir-${id}`);
      const { input, output } = mcpStreams();
      const client = clockedClient(t, input, output);
      const server = await gives(t, runClaudeToolServer({
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
        home,
        input,
        output,
        pubsub: google.client('close-order'),
        tokens: TOKENS,
        certs,
        mailroom: { onError: () => {} }, // the mailroom's errors stay out of the test's output
      }), 'the tool server started');
      const events = [];
      st.after(async () => {
        client.end();
        await gives(t, server.closed, 'the tool server closed');
        events.push(['server closed', fs.existsSync(path.join(dir, 'store.db'))]);
      });
      const initReply = await client.initialize();
      assert.equal(initReply.error, undefined, `set-up: initialize: ${JSON.stringify(initReply.error)}`);
      const listed = await client.call('friends', { action: 'list' });
      assert.notEqual(listed.isError, true, `set-up: the tool server answers from its store: ${listed.content.map((c) => c.text).join('')}`);
      assert.equal(fs.existsSync(path.join(dir, 'store.db')), true, 'set-up: the tool server opened its store in the folder');

      const out = await runHooks();

      assert.deepEqual(events, [['server closed', true]], 'the tool server had closed its store while the store file and the folder were still there');
      assert.equal(out.ok, true, `the after-hooks ran with no error: ${out.error}`);
      assert.equal(fs.existsSync(home), false, 'the folder is removed after the hook');
    });
  });

  test('makeTempDir: when a later t.after hook throws, the store that an earlier later hook closed was closed before the folder is removed, the folder is still removed, and the error still fails the test', async (t) => {
    await withStandInTest(t, async ({ t: st, runHooks, leftover }) => {
      const dir = makeTempDir(st, 'issue149-close-throw-');
      leftover(dir);
      const file = path.join(dir, 'store.db');
      const store = openStore(file);
      const events = [];
      const boom = new Error('a later after-hook failed');
      st.after(() => {
        store.close();
        events.push(['store closed', fs.existsSync(file)]);
      });
      st.after(() => {
        events.push('throws');
        throw boom;
      });
      store.setState('close-order', 'written');

      const out = await runHooks();

      assert.deepEqual(events, [['store closed', true], 'throws'], 'the store was closed while its file and folder were still there');
      assert.equal(fs.existsSync(dir), false, 'the folder is still removed after a later hook threw');
      assert.equal(out.ok, false, 'the error of the later hook still fails the test');
      const surfaced = out.error === boom || (out.error instanceof AggregateError && out.error.errors.includes(boom));
      assert.ok(surfaced, `the later hook's own error is the one that fails the test, as is or in an AggregateError, got: ${out.error}`);
    });
  });

  test('makeTempDir: with two folders on one test, a store in each that later t.after hooks close is closed before its folder is removed, and both folders are removed', async (t) => {
    await withStandInTest(t, async ({ t: st, runHooks, leftover }) => {
      const first = makeTempDir(st, 'issue149-close-two-');
      leftover(first);
      const second = makeTempDir(st, 'issue149-close-two-');
      leftover(second);
      const events = [];
      for (const [name, dir] of [['first', first], ['second', second]]) {
        const file = path.join(dir, 'store.db');
        const store = openStore(file);
        st.after(() => {
          store.close();
          events.push([`${name} store closed`, fs.existsSync(file)]);
        });
        store.setState('close-order', name);
      }

      const out = await runHooks();

      assert.deepEqual(events, [['first store closed', true], ['second store closed', true]], 'each store was closed while its file and folder were still there');
      assert.equal(out.ok, true, `the after-hooks ran with no error: ${out.error}`);
      assert.deepEqual([fs.existsSync(first), fs.existsSync(second)], [false, false], 'both folders are removed');
    });
  });
});
