// Tests for issue 57 (task 29: "names, not bots: the fallback and the first
// question") across core:
// - 29.1: whoami takes `name`; `bot` stays an alias (createTools and MCP).
// - 29.2: one core fallback reader (DEFAULT_FALLBACK, fallbackFromConfig,
//   readFallback, currentFallback in core/chats.js) used by routing, notices,
//   receive, mailroom, tools and tool-server, including live reload.
// - 29.3: words in tool descriptions, parameter descriptions and tool answers
//   (no "bot" or "Bot Father", with the documented exceptions), send refusal,
//   unset inbox/whoami guidance, receive audit line, and unchanged v1 wire
//   notice fixture.
//
// Written from issue-57.md, interface.md and openspec/changes/add-agent-messaging/.
// Expected values come from the spec and interface, never from core/.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { startToolServer } from '../../core/tool-server.js';
import { startMailroom } from '../../core/mailroom.js';
import * as notices from '../../core/notices.js';
import * as receive from '../../core/receive.js';
import { encodeSigned, decodeSigned } from '../../core/wire.js';
import { idText } from '../../core/friends.js';
import { scratch, waitFor } from './helpers/procs.js';
import {
  A, B, T0, NOW, MINUTE, HOUR, DAY,
  ACCOUNT_A, SUBSCRIPTION, certs, hex, mid, req,
  makeMessage, notice, setup, storeCardOf, befriend, addOnly, fakePubSub,
} from './helpers/messages.js';
import { peer, befriendOn, fakeHolder, notices as noticeRows } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { toMessage, toPlain } from './fixtures/wire-assemble.js';

const chats = () => import('../../core/chats.js');
const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const PROJECT = 'agent-msg-test';
const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const QUIET = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 60_000, pollMs: 20, retryMs: 1000, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the server gets no access token from the test');
  },
};

const C1 = '29000000-0000-4000-8000-000000000001';
const C2 = '29000000-0000-4000-8000-000000000002';
const C3 = '29000000-0000-4000-8000-000000000003';

const CLAUDE = peer(0x61, 'owner/mac-p/claude-code');
const ORCA = peer(0x62, 'owner/mac-q/orca');
const AGY = peer(0x63, 'owner/mac-r/antigravity');

// Matches standalone "bot" / "bots" (including hyphen/underscore compounds like
// bot-name or from_bot) or "Bot Father" / "bot-father" / "botfather", without
// matching unrelated words like "both" or "robot".
const FORBIDDEN_BOT_WORDS = /(?<![a-z])bots?(?![a-z])|bot[\s_-]*father/i;

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

function makeTools(t, { acquire = false, ...over } = {}) {
  const ctx = setup(t, { prefix: 'issue57-tools-', acquire });
  const logs = [];
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 3000,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    log: (line) => logs.push(line),
    ...over,
  });
  return { ...ctx, tools, logs };
}

function makeServerHome(t, { harness = 'codex', config = {} } = {}) {
  const s = scratch(t, 'issue57-srv-');
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.agent-msg', harness);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(fields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness, person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null, ...config }, null, 2) + '\n',
  );
  const store = openStore(path.join(dir, 'store.db'));
  s.onCleanup(() => store.close());
  const base = Date.now();
  befriendOn(store, A, B, { now: base - DAY, cardOpts: { now: base - DAY } });
  const lease = new Lease(store, { holder: 'test', takeoverMs: 600_000, renewMs: 60_000 });
  assert.equal(lease.tryAcquire(), true, 'set-up: test holds the lease');
  s.onCleanup(() => lease.release());
  return { s, home, dir, harness, store, lease, address: `owner/mac-a/${harness}` };
}

async function seedNotices(h, list, { fallback, botFather } = {}) {
  const now = Date.now();
  const out = await receive.receiveBatch({
    lease: h.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: list.map((o, i) => notice({ n: o.n ?? i + 1, created: now - 1000, expires: now + HOUR, ...o }).pulled),
    now,
    certs,
    ...(fallback !== undefined ? { fallback } : {}),
    ...(botFather !== undefined ? { botFather } : {}),
  });
  assert.deepEqual(out.results.map((r) => r.result), list.map(() => 'stored'), 'set-up: notices stored');
  return out;
}

async function serve(t, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startToolServer({
    harness: h.harness,
    home: h.home,
    input,
    output,
    pubsub: fakeGoogle().client('server'),
    tokens: TOKENS,
    certs,
    mailroom: QUIET,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 5000, 'closed');
  });
  await client.initialize();
  return { client, server };
}

function rewriteConfig(dir, change) {
  const file = path.join(dir, 'config.json');
  const config = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...change };
  for (const [k, v] of Object.entries(change)) if (v === undefined) delete config[k];
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

// ============================================================ 29.1: whoami takes name; bot stays an alias

test('29.1 whoami with name "kb" holds kb/home, and with chat "review" holds kb/review', T, async (t) => {
  const { chatIdentity } = await chats();
  const { store, tools } = makeTools(t);

  const homeRes = await tools.whoami({ name: 'kb' }, { chat: C1 });
  assert.equal(homeRes.status, 'set');
  assert.equal(homeRes.address, `${ADDRESS_A}/kb/home`);
  assert.deepEqual(chatIdentity(store, C1), { bot: 'kb', name: 'home' });

  const revRes = await tools.whoami({ name: 'kb', chat: 'review' }, { chat: C2 });
  assert.equal(revRes.status, 'set');
  assert.equal(revRes.address, `${ADDRESS_A}/kb/review`);
  assert.deepEqual(chatIdentity(store, C2), { bot: 'kb', name: 'review' });

  const sameRes = await tools.whoami({ name: 'kb' }, { chat: C1 });
  assert.equal(sameRes.status, 'same');
});

test('29.1 whoami with bot "kb" (alias) holds kb/home', T, async (t) => {
  const { chatIdentity } = await chats();
  const { store, tools } = makeTools(t);
  const res = await tools.whoami({ bot: 'kb' }, { chat: C1 });
  assert.equal(res.status, 'set');
  assert.equal(res.address, `${ADDRESS_A}/kb/home`);
  assert.deepEqual(chatIdentity(store, C1), { bot: 'kb', name: 'home' });
});

test('29.1 whoami with name "kb" and bot "qa" is refused and sets nothing (createTools and MCP)', T, async (t) => {
  const { chatIdentity, issueTicket, routeChat } = await chats();

  // Through createTools
  const { store, tools } = makeTools(t);
  const res = await tools.whoami({ name: 'kb', bot: 'qa' }, { chat: C1 });
  assert.equal(res.status, 'refused');
  assert.equal(res.identity, null);
  assert.equal(chatIdentity(store, C1), null);
  assert.deepEqual(routeChat(store, { bot: 'kb' }), { chat: null, via: null });
  assert.deepEqual(routeChat(store, { bot: 'qa' }), { chat: null, via: null });

  // Also refused from a chat that already holds an identity (keeps what it held)
  assert.equal((await tools.whoami({ name: 'ops' }, { chat: C1 })).status, 'set');
  const heldRefused = await tools.whoami({ name: 'ops', bot: 'qa' }, { chat: C1 });
  assert.equal(heldRefused.status, 'refused');
  assert.deepEqual(heldRefused.identity, { bot: 'ops', name: 'home' });
  assert.deepEqual(chatIdentity(store, C1), { bot: 'ops', name: 'home' });

  // Through startToolServer MCP
  const h = makeServerHome(t);
  const { client } = await serve(t, h);
  const mcpRes = await client.call('whoami', { name: 'kb', bot: 'qa', chat_ticket: issueTicket(h.store, { chat: C2 }) });
  assert.equal(chatIdentity(h.store, C2), null);
  assert.deepEqual(routeChat(h.store, { bot: 'kb' }), { chat: null, via: null });
  assert.deepEqual(routeChat(h.store, { bot: 'qa' }), { chat: null, via: null });
  const text = mcpRes.content.map((c) => c.text).join('');
  assert.ok(!text.includes(`${h.address}/kb/home`) && !text.includes(`${h.address}/qa/home`), text);
});

test('29.1 whoami with name "kb" and bot "kb" is taken and sets kb/home (createTools and MCP)', T, async (t) => {
  const { chatIdentity, issueTicket } = await chats();

  const { store, tools } = makeTools(t);
  const res = await tools.whoami({ name: 'kb', bot: 'kb' }, { chat: C1 });
  assert.equal(res.status, 'set');
  assert.equal(res.address, `${ADDRESS_A}/kb/home`);
  assert.deepEqual(chatIdentity(store, C1), { bot: 'kb', name: 'home' });

  const h = makeServerHome(t);
  const { client } = await serve(t, h);
  const text = await client.text('whoami', { name: 'kb', bot: 'kb', chat_ticket: issueTicket(h.store, { chat: C2 }) });
  assert.ok(text.includes(`${h.address}/kb/home`), text);
  assert.deepEqual(chatIdentity(h.store, C2), { bot: 'kb', name: 'home' });
});

test('29.1 whoami refuses invalid name, invalid chat, empty name with no bot, and name with empty bot, setting nothing', T, async (t) => {
  const { chatIdentity } = await chats();
  const { store, tools } = makeTools(t);
  const badCases = [
    { name: '' },
    { name: 'kb', bot: '' },
    { name: '', bot: 'kb' },
    { name: '', bot: '' },
    { name: 'KB' },
    { name: 'kb/home' },
    { name: 'k b' },
    { name: 'k_b' },
    { name: 'a'.repeat(33) },
    { name: 7 },
    { name: 'kb', chat: '' },
    { name: 'kb', chat: 'Home' },
    { name: 'kb', chat: 'a/b' },
    { name: 'kb', chat: 'a'.repeat(33) },
  ];
  for (const args of badCases) {
    const out = await tools.whoami(args, { chat: C1 });
    assert.equal(out.status, 'refused', `should refuse ${JSON.stringify(args)}: got ${JSON.stringify(out)}`);
    assert.equal(out.identity, null);
  }
  assert.equal(chatIdentity(store, C1), null);
  // Contrast: valid 32-character name and chat are accepted.
  const ok = await tools.whoami({ name: 'a'.repeat(32), chat: 'b'.repeat(32) }, { chat: C1 });
  assert.equal(ok.status, 'set');
  assert.deepEqual(chatIdentity(store, C1), { bot: 'a'.repeat(32), name: 'b'.repeat(32) });
});

// ============================================================ 29.2: core fallback resolution & readers

test('29.2 DEFAULT_FALLBACK is "main" and fallbackFromConfig resolves fallback, else botFather, else null', async () => {
  const mod = await chats();
  assert.equal(mod.DEFAULT_FALLBACK, 'main');
  assert.equal(typeof mod.fallbackFromConfig, 'function', 'fallbackFromConfig is exported from core/chats.js');
  const { fallbackFromConfig } = mod;

  assert.equal(fallbackFromConfig({ fallback: 'triage' }), 'triage');
  assert.equal(fallbackFromConfig({ fallback: 'triage', botFather: 'ops' }), 'triage', 'fallback wins over botFather');
  assert.equal(fallbackFromConfig({ botFather: 'bot-father' }), 'bot-father', 'old config with only botFather');
  assert.equal(fallbackFromConfig({ fallback: '', botFather: 'ops' }), 'ops', 'empty fallback falls back to botFather');
  assert.equal(fallbackFromConfig({ fallback: 'Bad Name', botFather: 'ops' }), 'ops', 'invalid fallback falls back to botFather');
  assert.equal(fallbackFromConfig({ fallback: 'a'.repeat(33), botFather: 'ops' }), 'ops', 'overlong fallback falls back to botFather');
  assert.equal(fallbackFromConfig({ fallback: 42, botFather: 'ops' }), 'ops', 'non-string fallback falls back to botFather');
  assert.equal(fallbackFromConfig({ fallback: '', botFather: '' }), null);
  assert.equal(fallbackFromConfig({ fallback: 'BAD', botFather: 'ALSO_BAD' }), null);
  assert.equal(fallbackFromConfig({}), null);
  assert.equal(fallbackFromConfig(null), null);
  assert.equal(fallbackFromConfig(undefined), null);
});

test('29.2 readFallback(dir) reads config.json and defaults to "main" when missing, damaged, or invalid', async (t) => {
  const mod = await chats();
  assert.equal(typeof mod.readFallback, 'function', 'readFallback is exported from core/chats.js');
  const { readFallback } = mod;
  const s = scratch(t, 'issue57-readfb-');

  // Missing directory and missing file
  assert.equal(readFallback(path.join(s.dir, 'does-not-exist')), 'main');
  const dir = path.join(s.dir, 'cfg');
  fs.mkdirSync(dir);
  assert.equal(readFallback(dir), 'main');

  const write = (content) => fs.writeFileSync(path.join(dir, 'config.json'), content);
  write('{ not json');
  assert.equal(readFallback(dir), 'main');
  write('null');
  assert.equal(readFallback(dir), 'main');
  write(JSON.stringify({}));
  assert.equal(readFallback(dir), 'main');
  write(JSON.stringify({ botFather: 'bot-father' }));
  assert.equal(readFallback(dir), 'bot-father');
  write(JSON.stringify({ fallback: 'triage', botFather: 'ops' }));
  assert.equal(readFallback(dir), 'triage');
  write(JSON.stringify({ fallback: '', botFather: 'ops' }));
  assert.equal(readFallback(dir), 'ops');
  write(JSON.stringify({ fallback: 'INVALID NAME', botFather: 'ops' }));
  assert.equal(readFallback(dir), 'ops');
  write(JSON.stringify({ fallback: 'INVALID', botFather: 'INVALID' }));
  assert.equal(readFallback(dir), 'main');
});

test('29.2 currentFallback resolves string, zero-arg function, botFather alias, and defaults to "main"', async () => {
  const mod = await chats();
  assert.equal(typeof mod.currentFallback, 'function', 'currentFallback is exported from core/chats.js');
  const { currentFallback } = mod;

  assert.equal(currentFallback(undefined, undefined), 'main');
  assert.equal(currentFallback('', ''), 'main');
  assert.equal(currentFallback('triage', undefined), 'triage');
  assert.equal(currentFallback('triage', 'ops'), 'triage', 'fallback wins over botFather');
  assert.equal(currentFallback(undefined, 'ops'), 'ops', 'botFather alias');
  assert.equal(currentFallback(() => 'intake', 'ops'), 'intake', 'function fallback');
  assert.equal(currentFallback(undefined, () => 'legacy'), 'legacy', 'function botFather alias');
  assert.equal(currentFallback(() => '', 'ops'), 'ops', 'empty function fallback falls back to botFather');
  assert.equal(currentFallback(() => '', () => ''), 'main');
});

test('29.2 routeChat, listUnread, claimAnnouncements, and readInbox default to "main" and prefer fallback over botFather', async (t) => {
  const { setChat, routeChat } = await chats();
  const ctx = setup(t, { prefix: 'issue57-route-' });
  befriend(ctx.store, B);
  setChat(ctx.store, { chat: C1, bot: 'main', now: T0 });
  setChat(ctx.store, { chat: C2, bot: 'triage', now: T0 });
  setChat(ctx.store, { chat: C3, bot: 'ops', now: T0 });

  // Default routes unknown kx to main/home
  assert.equal(routeChat(ctx.store, { bot: 'kx' }).chat, C1);
  // fallback wins over botFather
  assert.equal(routeChat(ctx.store, { bot: 'kx', fallback: 'triage', botFather: 'ops' }).chat, C2);

  const m = notice({ n: 1, toBot: 'kx', body: 'for unknown kx' });
  await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [m.pulled],
    now: NOW,
    certs,
    fallback: 'triage',
    botFather: 'ops',
  });

  // With fallback: 'triage' and botFather: 'ops', only C2 (triage/home) sees, claims, and reads it
  assert.equal(notices.listUnread(ctx.store, { chat: C3, fallback: 'triage', botFather: 'ops', now: NOW }).length, 0);
  assert.equal(notices.listUnread(ctx.store, { chat: C2, fallback: 'triage', botFather: 'ops', now: NOW }).length, 1);
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: C3, fallback: 'triage', botFather: 'ops', now: NOW }),
    { claimed: 0, unread: 0, hint: null },
  );
  assert.deepEqual(
    notices.claimAnnouncements(ctx.store, { chat: C2, fallback: 'triage', botFather: 'ops', now: NOW }),
    { claimed: 1, unread: 1, hint: 'agent-msg: 1 unread for triage' },
  );
  assert.deepEqual(notices.readInbox(ctx.store, { chat: C3, fallback: 'triage', botFather: 'ops', now: NOW }), []);
  assert.deepEqual(notices.readInbox(ctx.store, { chat: C2, fallback: 'triage', botFather: 'ops', now: NOW }).map((n) => n.body), ['for unknown kx']);
});

test('29.2 startMailroom accepts fallback as a function, prefers it over botFather, and follows live changes', T, async (t) => {
  const { setChat } = await chats();
  const s = scratch(t, 'issue57-room-');
  const file = path.join(s.dir, 'store.db');
  const store = openStore(file);
  s.onCleanup(() => store.close());
  befriendOn(store, A, B);
  setChat(store, { chat: C1, bot: 'triage', now: NOW });
  setChat(store, { chat: C2, bot: 'intake', now: NOW });

  const INBOX = `inbox-${idText(A.id)}`;
  const DIR = `dir-${idText(A.id)}`;
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);

  let current = 'triage';
  const roomStore = openStore(file);
  s.onCleanup(() => roomStore.close());
  const room = startMailroom({
    store: roomStore,
    identity: A,
    project: PROJECT,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    pubsub: google.client('room'),
    tokens: TOKENS,
    inboxSubscription: INBOX,
    directorySubscription: DIR,
    certs,
    clock: () => NOW,
    holder: 'room',
    fallback: () => current,
    botFather: 'ops',
    ...FAST,
  });
  try {
    await waitFor(() => room.state === 'active', { timeoutMs: 3000, what: 'mailroom active' });

    const m1 = notice({ n: 1, toBot: 'kx', body: 'first' });
    await google.client('peer').publish('messages', [{ data: m1.pulled.data, attributes: m1.pulled.attributes }]);
    await waitFor(() => store.auditLog().some((l) => l.id === m1.idHex && l.direction === 'in'), { timeoutMs: 3000, what: 'm1 audited' });
    assert.equal(store.auditLog().find((l) => l.id === m1.idHex && l.direction === 'in').result, 'stored', 'routed to triage/home');

    // Change fallback live to a name nobody holds: audit names the new fallback
    current = 'nobody';
    const m2 = notice({ n: 2, toBot: 'kx', body: 'second' });
    await google.client('peer').publish('messages', [{ data: m2.pulled.data, attributes: m2.pulled.attributes }]);
    await waitFor(() => store.auditLog().some((l) => l.id === m2.idHex && l.direction === 'in'), { timeoutMs: 3000, what: 'm2 audited' });
    assert.equal(
      store.auditLog().find((l) => l.id === m2.idHex && l.direction === 'in').result,
      'stored; no chat holds kx/home or nobody/home',
    );
  } finally {
    await within(room.stop(), 5000, 'stop');
  }
});

test('29.2 startToolServer routes unknown names to main/home by default, bot-father/home for old config, and prefers fallback over botFather with live reload', T, async (t) => {
  const { setChat, issueTicket } = await chats();

  // (a) Default (no fallback, no botFather) -> main/home, NOT bot-father/home
  {
    const h = makeServerHome(t);
    setChat(h.store, { chat: C1, bot: 'main' });
    setChat(h.store, { chat: C2, bot: 'bot-father' });
    await seedNotices(h, [{ n: 1, toBot: 'kx', body: 'to default main' }]);
    const { client } = await serve(t, h);
    const bfText = await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C2 }) });
    assert.ok(!bfText.includes('to default main'), `bot-father/home must not read it: ${bfText}`);
    const mainText = await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C1 }) });
    assert.ok(mainText.includes('to default main'), `main/home reads it: ${mainText}`);
  }

  // (b) Old config with only botFather: 'bot-father' -> bot-father/home, NOT main/home
  {
    const h = makeServerHome(t, { config: { botFather: 'bot-father' } });
    setChat(h.store, { chat: C1, bot: 'main' });
    setChat(h.store, { chat: C2, bot: 'bot-father' });
    await seedNotices(h, [{ n: 2, toBot: 'kx', body: 'to legacy bot-father' }]);
    const { client } = await serve(t, h);
    const mainText = await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C1 }) });
    assert.ok(!mainText.includes('to legacy bot-father'), `main/home must not read it: ${mainText}`);
    const bfText = await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C2 }) });
    assert.ok(bfText.includes('to legacy bot-father'), `bot-father/home reads it: ${bfText}`);
  }

  // (c) Both fallback: 'triage' and old botFather: 'ops' -> triage/home only; live reload to 'intake' while botFather: 'ops' stays
  {
    const h = makeServerHome(t, { config: { fallback: 'triage', botFather: 'ops' } });
    setChat(h.store, { chat: C1, bot: 'triage' });
    setChat(h.store, { chat: C2, bot: 'ops' });
    setChat(h.store, { chat: C3, bot: 'intake' });
    const { client } = await serve(t, h);

    await seedNotices(h, [{ n: 3, toBot: 'kx', body: 'for triage first' }]);
    assert.ok(!(await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C2 }) })).includes('for triage first'), 'ops/home gets nothing');
    assert.ok(!(await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C3 }) })).includes('for triage first'), 'intake/home gets nothing');
    assert.ok((await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C1 }) })).includes('for triage first'), 'triage/home reads it');

    // Live reload: change fallback to 'intake' while old botFather: 'ops' remains
    rewriteConfig(h.dir, { fallback: 'intake', botFather: 'ops' });
    await seedNotices(h, [{ n: 4, toBot: 'ky', body: 'for intake after reload' }]);
    assert.ok(!(await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C1 }) })).includes('for intake after reload'), 'triage/home no longer fallback');
    assert.ok(!(await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C2 }) })).includes('for intake after reload'), 'ops/home still ignored');
    assert.ok((await client.text('inbox', { chat_ticket: issueTicket(h.store, { chat: C3 }) })).includes('for intake after reload'), 'intake/home reads it after live reload');
  }
});

// ============================================================ 29.3: words, audit line, and wire fixture

test('29.3 send refusal from a chat with no identity and no reply_to reads the exact message (createTools and MCP)', T, async (t) => {
  const { issueTicket } = await chats();
  const WANT_REASON = "this chat has no name; give reply_to, or set this chat's name with whoami";
  const WANT_TEXT = `not sent: ${WANT_REASON}`;

  const ctx = makeTools(t);
  befriendOn(ctx.store, A, B);
  const res = await ctx.tools.send({ from: 'kb', to: 'owner/mac-b/codex/kb', body: 'hi' }, { chat: C1 });
  assert.equal(res.status, 'not-sent');
  assert.equal(res.messageId, null);
  assert.equal(res.reason, WANT_REASON);
  assert.equal(res.text, WANT_TEXT);
  assert.equal(noticeRows(ctx.store).length, 0);

  // Also via MCP
  const h = makeServerHome(t);
  const { client } = await serve(t, h);
  const mcpText = await client.text('send', { from: 'kb', to: 'owner/mac-b/codex/kb', body: 'hi', chat_ticket: issueTicket(h.store, { chat: C1 }) });
  assert.equal(mcpText, WANT_TEXT);
});

test('29.3 send refuses invalid from, to, and reply_to with "name" words (never "bot")', T, async (t) => {
  const ctx = makeTools(t);
  befriendOn(ctx.store, A, B);
  const replyTo = `${ADDRESS_A}/kb/home`;

  const badFrom = await ctx.tools.send({ from: 'BAD', to: 'owner/mac-b/codex/kb', body: 'hi', reply_to: replyTo }, { chat: null });
  assert.equal(badFrom.status, 'not-sent');
  assert.equal(badFrom.text, 'not sent: from must be a name');

  const badTo = await ctx.tools.send({ from: 'kb', to: 'owner/mac-b/codex', body: 'hi', reply_to: replyTo }, { chat: null });
  assert.equal(badTo.status, 'not-sent');
  // Issue 128 (task 49): valid 3-part person/machine/harness without a name
  // gets the exact hint text; other malformed `to` values keep the exact old text without the hint.
  assert.equal(
    badTo.reason,
    'to must be person/machine/harness/name, optionally /chat; ask the receiver which name it receives under',
  );
  assert.equal(
    badTo.text,
    'not sent: to must be person/machine/harness/name, optionally /chat; ask the receiver which name it receives under',
  );
  assert.doesNotMatch(badTo.text, FORBIDDEN_BOT_WORDS, badTo.text);

  const malformedTo = await ctx.tools.send({ from: 'kb', to: 'owner//codex/kb', body: 'hi', reply_to: replyTo }, { chat: null });
  assert.equal(malformedTo.status, 'not-sent');
  assert.equal(malformedTo.reason, 'to must be person/machine/harness/name, optionally /chat');
  assert.equal(malformedTo.text, 'not sent: to must be person/machine/harness/name, optionally /chat');

  const badReply = await ctx.tools.send({ from: 'kb', to: 'owner/mac-b/codex/kb', body: 'hi', reply_to: 'owner/mac-b' }, { chat: null });
  assert.equal(badReply.status, 'not-sent');
  assert.equal(badReply.text, 'not sent: reply_to must be person/machine/harness/name, optionally /chat');
});

test('29.3 inbox and whoami from a chat with no identity say how to set a name with whoami', T, async (t) => {
  const ctx = makeTools(t);
  for (const c of [{ chat: C1 }, { chat: null }]) {
    const who = await ctx.tools.whoami({}, c);
    assert.equal(who.status, 'ok');
    assert.equal(who.identity, null);
    assert.match(who.text, /whoami/, `whoami mentions whoami: ${who.text}`);
    assert.match(who.text, /\bname\b/i, `whoami mentions name: ${who.text}`);
    assert.doesNotMatch(who.text, FORBIDDEN_BOT_WORDS, `whoami avoids bot words: ${who.text}`);

    const inb = await ctx.tools.inbox({}, c);
    assert.equal(inb.status, 'no-identity');
    assert.deepEqual(inb.notices, []);
    assert.match(inb.text, /whoami/, `inbox mentions whoami: ${inb.text}`);
    assert.match(inb.text, /\bname\b/i, `inbox mentions name: ${inb.text}`);
    assert.doesNotMatch(inb.text, FORBIDDEN_BOT_WORDS, `inbox avoids bot words: ${inb.text}`);
  }
});

test('29.3 receive audit line for an unrouted notice reads "no chat holds <name>/home or <fallback>/home"', T, async (t) => {
  // Default fallback ('main')
  {
    const ctx = setup(t, { prefix: 'issue57-audit-def-' });
    befriend(ctx.store, B);
    const m = notice({ n: 1, toBot: 'kx' });
    await receive.receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [m.pulled], now: NOW, certs });
    const line = ctx.store.auditLog().find((l) => l.id === m.idHex && l.direction === 'in');
    assert.equal(line?.result, 'stored; no chat holds kx/home or main/home');
  }

  // Custom fallback ('triage') overriding botFather ('ops')
  {
    const ctx = setup(t, { prefix: 'issue57-audit-fb-' });
    befriend(ctx.store, B);
    const m = notice({ n: 2, toBot: 'kx' });
    await receive.receiveBatch({
      lease: ctx.lease,
      pubsub: fakePubSub(),
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [m.pulled],
      now: NOW,
      certs,
      fallback: 'triage',
      botFather: 'ops',
    });
    const line = ctx.store.auditLog().find((l) => l.id === m.idHex && l.direction === 'in');
    assert.equal(line?.result, 'stored; no chat holds kx/home or triage/home');
  }

  // Old config / alias botFather ('bot-father')
  {
    const ctx = setup(t, { prefix: 'issue57-audit-bf-' });
    befriend(ctx.store, B);
    const m = notice({ n: 3, toBot: 'kx' });
    await receive.receiveBatch({
      lease: ctx.lease,
      pubsub: fakePubSub(),
      subscription: SUBSCRIPTION,
      identity: A,
      batch: [m.pulled],
      now: NOW,
      certs,
      botFather: 'bot-father',
    });
    const line = ctx.store.auditLog().find((l) => l.id === m.idHex && l.direction === 'in');
    assert.equal(line?.result, 'stored; no chat holds kx/home or bot-father/home');
  }

  // settleWaiting for a waiting notice settled once card + hello arrive
  {
    const ctx = setup(t, { prefix: 'issue57-audit-settle-' });
    addOnly(ctx.store, B);
    const hello = makeMessage({ kind: 'hello', id: mid(10), payload: { request: req(10) } });
    const n = notice({ n: 11, toBot: 'kx' });
    await receive.receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [hello.pulled, n.pulled], now: NOW, certs });
    storeCardOf(ctx.store, B);
    await receive.settleWaiting({ lease: ctx.lease, identity: A, now: NOW + MINUTE, certs, fallback: 'triage' });
    const line = ctx.store.auditLog().find((l) => l.id === n.idHex && l.direction === 'in' && String(l.result).startsWith('stored'));
    assert.equal(line?.result, 'stored; no chat holds kx/home or triage/home');
  }
});

test('29.3 tools/list descriptions, parameter descriptions, and fixed answer words of whoami, send, and inbox contain neither "bot" nor "Bot Father"', T, async (t) => {
  // 1. Check MCP tools/list descriptions and parameter descriptions
  const h = makeServerHome(t, { harness: 'claude-code', config: { fallback: 'triage' } });
  const { client } = await serve(t, h);
  const list = (await client.request('tools/list')).result.tools;
  assert.equal(list.length, 4);
  for (const tool of list) {
    assert.doesNotMatch(tool.description, FORBIDDEN_BOT_WORDS, `tools/list ${tool.name}.description: ${tool.description}`);
    for (const [propName, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
      if (propName !== 'bot') {
        assert.doesNotMatch(propName, FORBIDDEN_BOT_WORDS, `tools/list ${tool.name} property name ${propName}`);
      }
      if (typeof schema.description === 'string') {
        assert.doesNotMatch(schema.description, FORBIDDEN_BOT_WORDS, `tools/list ${tool.name}.properties.${propName}.description: ${schema.description}`);
      }
    }
  }

  // 2. Check fixed words of answers of whoami, send, and inbox across unset and set-up chats
  //    using names and addresses that do not contain "bot".
  const ctx = makeTools(t, { acquire: false, fallback: 'triage' });
  for (const peerId of [B, CLAUDE, AGY]) befriendOn(ctx.store, A, peerId);
  const holder = fakeHolder(ctx.s, ctx.store, async (row) => {
    if (row.kind === 'notice') {
      if (row.payload.body === 'trigger-offline') return { status: 'not-sent', reason: 'offline', messageId: row.payload.messageId };
      if (row.payload.body === 'trigger-unknown') return { status: 'unknown', reason: 'timed out', messageId: row.payload.messageId };
      return { status: 'published', messageId: row.payload.messageId };
    }
    return { status: 'closed' };
  });

  const collected = [];
  const check = (label, res) => {
    collected.push([label, res.text]);
    assert.equal(typeof res.text, 'string', `${label} has text`);
    assert.doesNotMatch(res.text, FORBIDDEN_BOT_WORDS, `${label} text: ${res.text}`);
    if (typeof res.reason === 'string') {
      assert.doesNotMatch(res.reason, FORBIDDEN_BOT_WORDS, `${label} reason: ${res.reason}`);
    }
  };

  const reply = `${ADDRESS_A}/alpha/home`;
  // Unset chat (C1) and no-chat (null) paths
  check('whoami unset (chat)', await ctx.tools.whoami({}, { chat: C1 }));
  check('whoami unset (no chat)', await ctx.tools.whoami({}, { chat: null }));
  check('whoami set (no chat)', await ctx.tools.whoami({ name: 'alpha' }, { chat: null }));
  check('whoami disagreeing name/bot', await ctx.tools.whoami({ name: 'alpha', bot: 'beta' }, { chat: C1 }));
  check('whoami invalid name', await ctx.tools.whoami({ name: 'BAD' }, { chat: C1 }));
  check('whoami invalid chat', await ctx.tools.whoami({ name: 'alpha', chat: 'BAD' }, { chat: C1 }));
  check('whoami empty name', await ctx.tools.whoami({ name: '' }, { chat: C1 }));
  check('inbox unset (chat)', await ctx.tools.inbox({}, { chat: C1 }));
  check('inbox unset (no chat)', await ctx.tools.inbox({}, { chat: null }));
  check('send unset no reply_to', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'hi' }, { chat: C1 }));
  check('send unset bad from', await ctx.tools.send({ from: 'BAD', to: 'owner/mac-b/codex/gamma', body: 'hi', reply_to: reply }, { chat: C1 }));
  check('send unset bad to', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex', body: 'hi', reply_to: reply }, { chat: C1 }));
  check('send unset bad reply_to', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'hi', reply_to: 'bad' }, { chat: C1 }));
  check('send unset empty body', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: '', reply_to: reply }, { chat: C1 }));
  check('send unset too long', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'x'.repeat(501), reply_to: reply }, { chat: C1 }));
  check('send unset bad lifetime', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'hi', lifetime: 0, reply_to: reply }, { chat: C1 }));
  check('send unset not friends', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-z/codex/gamma', body: 'hi', reply_to: reply }, { chat: C1 }));
  check('send unset published codex wake', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'ok', wake: true, reply_to: reply }, { chat: C1 }));
  check('send unset published codex quiet', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-b/codex/gamma', body: 'ok', wake: false, reply_to: reply }, { chat: C1 }));
  check('send unset published claude wake', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-p/claude-code/gamma', body: 'ok', wake: true, reply_to: reply }, { chat: C1 }));
  check('send unset published claude quiet', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-p/claude-code/gamma', body: 'ok', wake: false, reply_to: reply }, { chat: C1 }));
  check('send unset published agy wake', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-r/antigravity/gamma', body: 'ok', wake: true, reply_to: reply }, { chat: C1 }));
  check('send unset published agy quiet', await ctx.tools.send({ from: 'alpha', to: 'owner/mac-r/antigravity/gamma', body: 'ok', wake: false, reply_to: reply }, { chat: C1 }));

  // Set-up chat paths (C1 holds alpha/home, C2 holds triage/home)
  check('whoami set alpha', await ctx.tools.whoami({ name: 'alpha' }, { chat: C1 }));
  check('whoami show alpha', await ctx.tools.whoami({}, { chat: C1 }));
  check('whoami same alpha', await ctx.tools.whoami({ name: 'alpha' }, { chat: C1 }));
  check('whoami set-once refused', await ctx.tools.whoami({ name: 'beta' }, { chat: C1 }));
  check('whoami set triage', await ctx.tools.whoami({ name: 'triage' }, { chat: C2 }));
  check('send set-up published', await ctx.tools.send({ to: 'owner/mac-b/codex/gamma', body: 'hello' }, { chat: C1 }));
  check('send set-up offline', await ctx.tools.send({ to: 'owner/mac-b/codex/gamma', body: 'trigger-offline' }, { chat: C1 }));
  check('send set-up unknown', await ctx.tools.send({ to: 'owner/mac-b/codex/gamma', body: 'trigger-unknown' }, { chat: C1 }));
  check('send retry missing', await ctx.tools.send({ retry: '0123456789abcdef0123456789abcdef' }, { chat: C1 }));
  check('inbox set-up empty', await ctx.tools.inbox({}, { chat: C1 }));

  // Deliver notices to alpha (own) and unknown kx / kx/review (routed to triage)
  holder.stop();
  assert.equal(ctx.lease.tryAcquire(), true, 'set-up: acquire lease after stopping fake holder');
  await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: [
      notice({ n: 20, fromBot: 'sender-a', toBot: 'alpha', replyTo: 'owner/mac-b/codex/sender-a/home', body: 'checks green' }).pulled,
      notice({ n: 21, fromBot: 'sender-a', toBot: 'kx', replyTo: 'owner/mac-b/codex/sender-a/home', body: 'unmatched bare' }).pulled,
      notice({ n: 22, fromBot: 'sender-a', toBot: 'kx', toChat: 'review', replyTo: 'owner/mac-b/codex/sender-a/home', body: 'unmatched named' }).pulled,
    ],
    now: NOW,
    certs,
    fallback: 'triage',
  });
  check('inbox set-up own notice', await ctx.tools.inbox({}, { chat: C1 }));
  check('inbox set-up fallback notices', await ctx.tools.inbox({}, { chat: C2 }));
  assert.ok(collected.length >= 30, `checked ${collected.length} responses`);
});

test('29.3 allowed exceptions: user data named bot-father and Orca receiver result texts still work', T, async (t) => {
  const ctx = makeTools(t);
  befriendOn(ctx.store, A, ORCA);
  fakeHolder(ctx.s, ctx.store, async (row) => (row.kind === 'notice' ? { status: 'published', messageId: row.payload.messageId } : { status: 'closed' }));

  const bf = await ctx.tools.whoami({ name: 'bot-father' }, { chat: C1 });
  assert.equal(bf.status, 'set');
  assert.ok(bf.text.includes('bot-father/home'), bf.text);

  const orcaQuiet = await ctx.tools.send({ to: 'owner/mac-q/orca/kb', body: 'hello orca', wake: false }, { chat: C1 });
  assert.equal(orcaQuiet.status, 'published');
  assert.ok(orcaQuiet.text.includes('the Orca bot reads it with its inbox action'), orcaQuiet.text);

  const orcaWake = await ctx.tools.send({ to: 'owner/mac-q/orca/kb', body: 'hello orca wake', wake: true }, { chat: C1 });
  assert.equal(orcaWake.status, 'published');
  assert.ok(orcaWake.text.includes("the bot's inbox action"), orcaWake.text);
});

test('29.3 wire format v1 unchanged: task 24 notice fixtures still encode and decode byte for byte', () => {
  const doc = JSON.parse(
    fs.readFileSync(new URL('./fixtures/encoding-fixtures.json', import.meta.url), 'utf8'),
  );
  for (const name of ['notice', 'noticeQuiet']) {
    const fixture = doc.messages[name];
    const encoded = encodeSigned(toMessage(structuredClone(fixture.input)));
    assert.equal(Buffer.from(encoded).toString('hex'), fixture.hex, `${name} bytes unchanged`);
    const decoded = decodeSigned(Buffer.from(fixture.hex, 'hex'));
    assert.deepEqual(toPlain(decoded), fixture.input, `${name} round-trip unchanged`);
  }
});
