// Shared helpers for the Antigravity plugin tests (issue 31, task 22).
// Not a test file (no .test.js suffix). Node 26 built-ins only.
//
// - pluginDir: plugins/antigravity, the folder `agy plugin install` installs.
// - Dynamic module loaders (`loadConfig`, `loadGate`, `loadSessionStart`,
//   `loadPreInvocation`, `loadPreToolUse`, `loadServer`, `loadWaker`,
//   `loadMailroom`) let each individual test register and report red cleanly
//   before the implementation exists.
// - antigravityStore: real SQLite store at <home>/.heyfleet/antigravity/store.db
//   with B and C befriended and notices seeded through receiveBatch.
// - makeHome: a scratch home set up for one harness as `heyfleet setup` leaves it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { loadOrCreateIdentity } from '../../../core/identity.js';
import { idText, addFriend, receiveHello } from '../../../core/friends.js';
import { cardKeys } from '../../../core/directory.js';
import { friendCode } from '../../../core/friend-code.js';
import { setChat } from '../../../core/chats.js';
import * as receive from '../../../core/receive.js';
import { repoRoot } from '../../core/helpers/procs.js';
import {
  A, B, C, T0, DAY, HOUR,
  SUBSCRIPTION, certs, hex, mid, req, codeRaw, notice, befriend, storeCardOf, fakePubSub,
} from '../../core/helpers/messages.js';

export const pluginDir = path.join(repoRoot, 'plugins', 'antigravity');
export const scriptsDir = path.join(pluginDir, 'scripts');
export const hooksDir = path.join(pluginDir, 'hooks');
export const sidecarDir = path.join(pluginDir, 'sidecars', 'mailroom');

// Dynamic loaders for plugins/antigravity modules under test.
const load = (file) => import(pathToFileURL(file).href);
export const loadConfig = () => load(path.join(scriptsDir, 'config.js'));
export const loadGate = () => load(path.join(scriptsDir, 'gate.js'));
export const loadSessionStart = () => load(path.join(hooksDir, 'session-start.js'));
export const loadPreInvocation = () => load(path.join(hooksDir, 'pre-invocation.js'));
export const loadPreToolUse = () => load(path.join(hooksDir, 'pre-tool-use.js'));
export const loadServer = () => load(path.join(scriptsDir, 'server.js'));
export const loadWaker = () => load(path.join(sidecarDir, 'waker.js'));
export const loadMailroom = () => load(path.join(sidecarDir, 'main.js'));

// Antigravity desktop app markers (design.md "Spike: Antigravity app").
export const APP_LS = '/Applications/Antigravity.app/Contents/Resources/bin/language_server';
export const APP_TRANSCRIPT = '/Users/someone/.gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl';
export const CLI_TRANSCRIPT = '/Users/someone/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl';
export const IDE_TRANSCRIPT = '/Users/someone/.gemini/antigravity-ide/brain/conv-1/.system_generated/logs/transcript.jsonl';

export const FULL_SERVER = 'heyfleet_heyfleet';
export const TOOL_NAMES = ['friends', 'inbox', 'send', 'whoami'];
export const PROJECT = 'heyfleet-test';

// Mailroom timings fast enough for deterministic tests.
export const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
export const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 50, retryMs: 1000, minEmptyGapMs: 10 };

export const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('no live Google call in these tests: accessToken must not be called');
  },
};

export function envWithoutOrca(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ORCA_')) env[k] = v;
  }
  return { ...env, ...extra };
}

export function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
}

export function listTree(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(r);
      if (entry.isDirectory()) walk(path.join(abs, entry.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ------------------------------------------------------------ store & config

export const antigravityDir = (home) => path.join(home, '.heyfleet', 'antigravity');
export const antigravityStoreFile = (home) => path.join(antigravityDir(home), 'store.db');

export function writeConfig(home, patch) {
  const dir = antigravityDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const next = { ...prev, ...patch };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
  }
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
}

export function antigravityStore(s, home, { base = T0 } = {}) {
  const file = antigravityStoreFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the seed lease is taken');
  storeCardOf(store, B, { now: base - DAY });
  befriend(store, B, { now: base - DAY, card: false, helloId: mid(0xf0) });
  storeCardOf(store, C, { now: base - DAY });
  befriend(store, C, { now: base - DAY, card: false, helloId: mid(0xf1) });

  const make = ({
    n,
    from = B,
    toBot = 'kb',
    toChat = '',
    replyTo,
    wake = false,
    body = `notice ${n} body`,
    created = base + n,
    expires = base + HOUR,
  }) => ({
    id: hex(mid(n)),
    body,
    m: notice({ n, from, toBot, toChat, ...(replyTo === undefined ? {} : { replyTo }), wake, body, created, expires }),
  });

  return {
    store,
    file,
    base,
    lease,
    async seed(list, { now = base + 2 * 60_000, seedLease = lease } = {}) {
      const made = list.map(make);
      const out = await receive.receiveBatch({
        lease: seedLease,
        pubsub: fakePubSub(),
        subscription: SUBSCRIPTION,
        identity: A,
        batch: made.map((x) => x.m.pulled),
        now,
        certs,
      });
      assert.deepEqual(
        out.results.map((r) => r.result),
        made.map(() => 'stored'),
        'set-up: seeded through receiveBatch',
      );
      return made;
    },
  };
}

// Like antigravityStore, but using `homeMeta.identity` (from makeHome) so the
// real Antigravity tool server and mailroom share the exact same identity,
// friends (B and C), and sealed notices.
export function antigravityStoreFor(s, homeMeta, { base = T0 } = {}) {
  const file = antigravityStoreFile(homeMeta.home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the seed lease is taken');

  const self = { id: homeMeta.identity.id, code: codeRaw(homeMeta.identity) };
  for (const [peer, helloByte] of [[B, 0xf0], [C, 0xf1]]) {
    storeCardOf(store, peer, { now: base - DAY });
    addFriend(store, { self, peer: { id: peer.id, code: codeRaw(peer) }, now: base - DAY });
    const out = receiveHello(store, {
      self,
      message: {
        kind: 'hello',
        from: peer.id,
        to: homeMeta.identity.id,
        id: mid(helloByte),
        created: base - DAY,
        expires: base,
        payload: { request: req(0x0f), senderCode: codeRaw(peer), receiverCode: self.code },
      },
      now: base - DAY,
    });
    assert.equal(out.outcome, 'friend', 'set-up: peer is a friend');
  }

  const sub = `inbox-${homeMeta.id}`;
  const make = ({
    n,
    from = B,
    toBot = 'kb',
    toChat = '',
    replyTo,
    wake = false,
    body = `notice ${n} body`,
    created = base + n,
    expires = base + HOUR,
  }) => ({
    id: hex(mid(n)),
    body,
    m: notice({
      n,
      from,
      to: homeMeta.identity,
      toBot,
      toChat,
      ...(replyTo === undefined ? {} : { replyTo }),
      wake,
      body,
      created,
      expires,
    }),
  });

  return {
    store,
    file,
    base,
    lease,
    async seed(list, { now = base + 2 * 60_000, seedLease = lease } = {}) {
      const made = list.map(make);
      const out = await receive.receiveBatch({
        lease: seedLease,
        pubsub: fakePubSub(),
        subscription: sub,
        identity: homeMeta.identity,
        batch: made.map((x) => x.m.pulled),
        now,
        certs,
      });
      assert.deepEqual(
        out.results.map((r) => r.result),
        made.map(() => 'stored'),
        'set-up: seeded through receiveBatch',
      );
      return made;
    },
  };
}

export function makeHome(s, name, harness, { person = 'owner', machine, account, robot = null, fallback } = {}) {
  const home = path.join(s.dir, name);
  const dir = path.join(home, '.heyfleet', harness);
  const identity = loadOrCreateIdentity(dir);
  const cfg = { v: 1, harness, person, machine, project: PROJECT, account, robot };
  if (fallback !== undefined) cfg.fallback = fallback;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2) + '\n');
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

export function setIdentity(store, chat, bot, name = 'home') {
  const r = setChat(store, { chat, bot, name });
  assert.equal(r.status, 'set', `set-up: ${chat} takes ${bot}/${name}`);
  return r;
}

// ------------------------------------------------------------ Antigravity hook payloads

const opt = (opts, key, fallback) => (Object.hasOwn(opts, key) ? opts[key] : fallback);
function omitKeys(opts, keys) {
  const rest = {};
  for (const [k, v] of Object.entries(opts)) {
    if (!keys.has(k)) rest[k] = v;
  }
  return rest;
}

export function sessionInput(opts = {}) {
  const conversationId = opt(opts, 'conversationId', 'conv-1');
  const transcriptPath = opt(opts, 'transcriptPath', APP_TRANSCRIPT);
  const input = {
    hookEventName: 'SessionStart',
    cwd: '/Users/someone/project',
    ...omitKeys(opts, new Set(['conversationId', 'transcriptPath'])),
  };
  if (conversationId !== undefined) input.conversationId = conversationId;
  if (transcriptPath !== undefined) input.transcriptPath = transcriptPath;
  return input;
}

export function preInvocationInput(opts = {}) {
  const conversationId = opt(opts, 'conversationId', 'conv-1');
  const transcriptPath = opt(opts, 'transcriptPath', APP_TRANSCRIPT);
  const invocationNum = opt(opts, 'invocationNum', 0);
  const input = {
    hookEventName: 'PreInvocation',
    cwd: '/Users/someone/project',
    ...omitKeys(opts, new Set(['conversationId', 'transcriptPath', 'invocationNum'])),
  };
  if (conversationId !== undefined) input.conversationId = conversationId;
  if (transcriptPath !== undefined) input.transcriptPath = transcriptPath;
  if (invocationNum !== undefined) input.invocationNum = invocationNum;
  return input;
}

export function lazyToolInput(opts = {}) {
  const conversationId = opt(opts, 'conversationId', 'conv-1');
  const transcriptPath = opt(opts, 'transcriptPath', APP_TRANSCRIPT);
  const serverName = opt(opts, 'serverName', FULL_SERVER);
  const toolName = opt(opts, 'toolName', 'whoami');
  const args = opt(opts, 'args', { name: 'kb' });
  const id = opt(opts, 'id', 'tc-1');
  const toolArgs = { ServerName: serverName, ToolName: toolName };
  if (args !== undefined) toolArgs.Arguments = args;
  const input = {
    hookEventName: 'PreToolUse',
    cwd: '/Users/someone/project',
    toolCall: { id, name: 'call_mcp_tool', args: toolArgs },
    ...omitKeys(opts, new Set(['conversationId', 'transcriptPath', 'serverName', 'toolName', 'args', 'id'])),
  };
  if (conversationId !== undefined) input.conversationId = conversationId;
  if (transcriptPath !== undefined) input.transcriptPath = transcriptPath;
  return input;
}

export function eagerToolInput(opts = {}) {
  const conversationId = opt(opts, 'conversationId', 'conv-1');
  const transcriptPath = opt(opts, 'transcriptPath', APP_TRANSCRIPT);
  const name = opt(opts, 'name', 'mcp_heyfleet_heyfleet_whoami');
  const args = opt(opts, 'args', { name: 'kb' });
  const id = opt(opts, 'id', 'tc-1');
  const toolCall = { id, name };
  if (args !== undefined) toolCall.args = args;
  const input = {
    hookEventName: 'PreToolUse',
    cwd: '/Users/someone/project',
    toolCall,
    ...omitKeys(opts, new Set(['conversationId', 'transcriptPath', 'name', 'args', 'id'])),
  };
  if (conversationId !== undefined) input.conversationId = conversationId;
  if (transcriptPath !== undefined) input.transcriptPath = transcriptPath;
  return input;
}

export const unreadLine = (n, name) => `heyfleet: ${n} unread for ${name}`;

export const hintEnvelope = (hint) => ({
  injectSteps: [{ systemMessage: { systemMessage: hint } }],
});

// ------------------------------------------------------------ waker stand-ins

export function sendRecorder(result = true) {
  const calls = [];
  const sendMessage = async (conversationId, message) => {
    calls.push([conversationId, message]);
    return typeof result === 'function' ? result(conversationId, message) : result;
  };
  return { calls, sendMessage };
}

export function checkRecorder(result = { status: 'open', runState: 'IDLE' }) {
  const calls = [];
  const checkChat = async (conversationId) => {
    calls.push(conversationId);
    return typeof result === 'function' ? result(conversationId) : result;
  };
  return { calls, checkChat };
}

// Extracts hook command entries from an Antigravity hooks.json event list
// (supports both direct command objects and matcher groups with `hooks: [...]`).
export function hookCommands(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const item of entries) {
    if (item?.type === 'command') out.push(item);
    else if (Array.isArray(item?.hooks)) {
      for (const h of item.hooks) if (h?.type === 'command') out.push(h);
    }
  }
  return out;
}
