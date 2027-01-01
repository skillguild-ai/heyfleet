// The tool `friends` with the action `mailboxes` through each tool server,
// end to end over MCP: core/tool-server.js (Claude Code, Codex, GitHub
// Copilot), plugins/antigravity/scripts/server.js and
// plugins/orca/bin/server.js.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec harness-plugins "The same tools everywhere" (`friends`
// offers `mailboxes`, with no other parameter; the results are the same in
// every harness; scenario "Tool server started before setup"); chat-views
// "The panel of an app" (the groups of mailboxes; in Orca the `home` of each
// Orca bot is shown as its Home Chat, by the id from Orca's list, with no
// time) and "Where each app shows the choice and the panel" (each chat by its
// id and with no title); design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 42, 43 and 45 (no title in
// any tool answer, also in Orca; `orca-home:<bot>` is never shown).
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); Orca's are those of its own tests, with
// the orca CLI a stand-in (test/plugins/orca/helpers.js).

process.env.TZ = 'UTC'; // localTime gives the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { setChat } from '../../core/chats.js';
import { localTime } from '../../core/sent.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE, HOUR, DAY } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { assertNotSetUp } from '../core/helpers/not-set-up.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';
import {
  KQ_ID, HOME_S, OWN_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, within,
} from './orca/helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESSES = ['claude-code', 'codex', 'copilot', 'antigravity'];
const OTHER = { 'claude-code': 'codex', codex: 'claude-code', copilot: 'codex', antigravity: 'codex' };
const textOf = (result) => result.content.map((c) => c.text).join('');

const HEADER = 'mailboxes of this app on this computer:';
const C1 = '019b2e3a-7c41-7d22-9e10-0000000000a1';
const C2 = '019b2e3a-7c41-7d22-9e10-0000000000a2';

// One tool server of `harness` on `home`, closed when the test ends.
async function serve(t, harness, home, { pubsub, tokens = TOKENS, orca } = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin' }, orca: orca ?? (async () => ({ ok: false })), input, output, submitTimeoutMs: 300 });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({ harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300 });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

function assertMailboxesInEnum(tools, where) {
  const friends = tools.find((x) => x.name === 'friends');
  assert.ok(friends, `${where}: friends is listed`);
  const actions = friends.inputSchema?.properties?.action?.enum ?? [];
  assert.ok(actions.includes('mailboxes'), `${where}: the action enum of friends has mailboxes: ${JSON.stringify(actions)}`);
  for (const old of ['list', 'add', 'remove', 'confirm', 'jobs', 'connect']) assert.ok(actions.includes(old), `${where}: ${old} stays`);
}

// ============================================================ before setup

for (const harness of [...HARNESSES, 'orca']) {
  test(`${harness}: not set up, friends offers mailboxes and answers it with the not-set-up text as an error`, T, async (t) => {
    const s = scratch(t, `mailboxes-bare-${harness}-`);
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    const client = await serve(t, harness, home, { pubsub: google.client(`${harness}-bare`) });
    assertMailboxesInEnum((await client.request('tools/list')).result.tools, harness);
    const r = await client.call('friends', { action: 'mailboxes' });
    assert.equal(r.isError, true, `${harness}: isError`);
    assertNotSetUp(textOf(r), harness);
  });
}

// ============================================================ the four plugins

// The same rows in every plugin: chat 1 holds kq/home, chat 2 kq/review;
// messages wait for kq (no chat name), qa/review (from a friend) and ops (a
// report of Heyfleet); an expired one and a read one are left out.
function seed(h, harness, other, base) {
  const friendId = h.me(other).id;
  h.withStore(harness, (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', now: base - 3 * HOUR }).status, 'set');
    assert.equal(setChat(store, { chat: C2, bot: 'kq', name: 'review', now: base - 2 * HOUR }).status, 'set');
    const ins = store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
       VALUES (?, ?, ?, 'alpha', ?, ?, ?, ?, 'a message', ?, ?, ?, 'none', 1, ?)`,
    );
    const there = h.me(other);
    const notice = (id, toBot, toChat, { expires = base + DAY, state = 'unread', kind = 'notice' } = {}) =>
      ins.run(
        id, kind, kind === 'report' ? null : friendId, `${there.address}/alpha`, toBot, toChat, `${there.address}/alpha`,
        base - MINUTE, expires, there.account, state,
      );
    notice('a'.repeat(32), 'kq', '');
    notice('b'.repeat(32), 'qa', 'review');
    notice(`report-${'c'.repeat(32)}`, 'ops', '', { kind: 'report' });
    notice('d'.repeat(32), 'old', '', { expires: base - MINUTE });
    notice('e'.repeat(32), 'zz', '', { state: 'read' });
  });
}

const expectedText = (base) =>
  [
    HEADER,
    `kq/home — chat ${C1} since ${localTime(base - 3 * HOUR)}`,
    `kq/review — chat ${C2} since ${localTime(base - 2 * HOUR)}`,
    'main/home — held by no chat — the fallback name',
    'ops/home — held by no chat',
    'qa/review — held by no chat',
  ].join('\n');

test('friends mailboxes answers the same list over MCP in Claude Code, Codex, GitHub Copilot and Antigravity, with no title', T, async (t) => {
  const base = Date.now();
  const texts = {};
  for (const harness of HARNESSES) {
    const other = OTHER[harness];
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    seed(h, harness, other, base);
    const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    assertMailboxesInEnum((await client.request('tools/list')).result.tools, harness);
    const r = await client.call('friends', { action: 'mailboxes' });
    assert.notEqual(r.isError, true, `${harness}: ${textOf(r)}`);
    texts[harness] = textOf(r);
    assert.equal(texts[harness], expectedText(base), harness);
    assert.doesNotMatch(texts[harness], /title/i, harness);
    // The other parameters are ignored.
    const extra = await client.call('friends', { action: 'mailboxes', address: h.me(other).address, start: 'at-once' });
    assert.equal(textOf(extra), texts[harness], `${harness}: other parameters change nothing`);
  }
  assert.equal(new Set(Object.values(texts)).size, 1, 'the same text in every plugin');
});

test('an unknown action of friends names mailboxes among the actions, over MCP', T, async (t) => {
  const h = connectHome(t);
  await h.install('codex');
  const client = await serve(t, 'codex', h.home, { pubsub: h.mail.client('codex-server'), tokens: h.tokens });
  // The schema of the action is an enum: an unknown value is refused before
  // the tool, so the tools are asked directly for the refusal text.
  const tools = h.tools('codex', { mailroom: false, home: null });
  // Updated 2026-12-31 for the approved free-chat-name spec: friends adds action `free`.
  assert.deepEqual(await tools.friends({ action: 'move' }), { status: 'refused', text: 'action must be list, add, remove, confirm, jobs, connect, mailboxes or free' });
  const r = await client.request('tools/call', { name: 'friends', arguments: { action: 'move' } });
  assert.ok(r.error || r.result?.isError === true, `an unknown action is refused over MCP: ${JSON.stringify(r)}`);
});

// ============================================================ Orca

const chatEnv = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });

// A home set up for orca with the Orca bot kq: orca-home:kq holds kq/home, its
// own chat OWN_S holds kq/review since `since`, and a notice from B waits for
// qa/review. `chats` is what Orca's list of kq's chats answers.
async function orcaWorld(t, { chats, ps } = {}) {
  const s = scratch(t, 'mailboxes-orca-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  const since = base - HOUR;
  assert.equal(setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: since }).status, 'set');
  await ctx.seed([{ n: 1, toBot: 'qa', toChat: 'review', body: 'for qa/review' }], { now: base + 1000 });
  ctx.lease.release();
  const kqChats =
    chats === undefined
      ? chatsOf('kq', [
        { id: HOME_S, home: true, title: 'Daily work' },
        { id: OWN_S, home: false, title: 'Release notes' },
      ])
      : chats;
  const fake = fakeOrca({
    ps: ps ?? psOf([botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S)])]),
    chats: kqChats === null ? {} : { [KQ_ID]: kqChats, kq: kqChats },
  });
  return { home, store: ctx.store, since, fake };
}

async function inOrca(t, home, orca, id = OWN_S) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startOrcaToolServer({ home, env: chatEnv(id), orca, input, output, submitTimeoutMs: 300 });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the Orca tool server to close');
  });
  await client.initialize();
  return client;
}

function assertNothingInternal(text) {
  assert.ok(!text.includes('orca-home:'), `orca-home: is never shown: ${text}`);
  assert.ok(!text.includes('Daily work') && !text.includes('Release notes'), `no title of a chat: ${text}`);
  assert.doesNotMatch(text, /title/i, text);
}

test('orca: friends mailboxes shows the home of kq as its Home Chat by the id from Orca\'s list, with no time; the named chat by its Orca chat id and time; no title', T, async (t) => {
  const w = await orcaWorld(t);
  const client = await inOrca(t, w.home, w.fake.orca);
  assertMailboxesInEnum((await client.request('tools/list')).result.tools, 'orca');
  const r = await client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  const text = textOf(r);
  assert.equal(
    text,
    [
      HEADER,
      `kq/home — the Home Chat, chat ${HOME_S}`,
      `kq/review — chat ${OWN_S} since ${localTime(w.since)}`,
      'main/home — held by no chat — the fallback name',
      'qa/review — held by no chat',
    ].join('\n'),
  );
  assertNothingInternal(text);
  assert.ok(
    w.fake.calls.some((args) => args[0] === 'bot' && args[1] === 'chats' && args.includes('--all') && args[args.indexOf('--bot') + 1] === KQ_ID),
    `Orca's list of kq's chats is asked for with --all: ${JSON.stringify(w.fake.calls)}`,
  );
});

test('orca: from the Home Chat itself the list is the same', T, async (t) => {
  const w = await orcaWorld(t);
  const fromOwn = textOf(await (await inOrca(t, w.home, w.fake.orca, OWN_S)).call('friends', { action: 'mailboxes' }));
  const fromHome = textOf(await (await inOrca(t, w.home, w.fake.orca, HOME_S)).call('friends', { action: 'mailboxes' }));
  assert.equal(fromHome, fromOwn);
  assert.ok(fromHome.split('\n').includes(`kq/home — the Home Chat, chat ${HOME_S}`), fromHome);
});

test('orca: when Orca gives no list of kq\'s chats, the home row names the Home Chat of the Orca bot kq, with no id and no time', T, async (t) => {
  const w = await orcaWorld(t, { chats: null });
  const client = await inOrca(t, w.home, w.fake.orca);
  const r = await client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  const lines = textOf(r).split('\n');
  assert.equal(lines[0], HEADER);
  assert.ok(lines.includes('kq/home — the Home Chat of the Orca bot kq'), textOf(r));
  assert.ok(lines.includes(`kq/review — chat ${OWN_S} since ${localTime(w.since)}`), textOf(r));
  assertNothingInternal(textOf(r));
});

test('orca: when Orca\'s list has no Home Chat, the home row names the Home Chat of the Orca bot kq', T, async (t) => {
  const w = await orcaWorld(t, { chats: chatsOf('kq', [{ id: OWN_S, home: false, title: 'Release notes' }]) });
  const client = await inOrca(t, w.home, w.fake.orca);
  const lines = textOf(await client.call('friends', { action: 'mailboxes' })).split('\n');
  assert.ok(lines.includes('kq/home — the Home Chat of the Orca bot kq'), lines.join('\n'));
  assertNothingInternal(lines.join('\n'));
});

test('orca: when Orca cannot be asked at all, the home row names the Home Chat of the Orca bot kq', T, async (t) => {
  const w = await orcaWorld(t);
  const client = await inOrca(t, w.home, async () => ({ ok: false }));
  const r = await client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  const lines = textOf(r).split('\n');
  assert.ok(lines.includes('kq/home — the Home Chat of the Orca bot kq'), textOf(r));
  assert.ok(lines.includes('main/home — held by no chat — the fallback name'), textOf(r));
  assert.ok(lines.includes('qa/review — held by no chat'), textOf(r));
  assertNothingInternal(textOf(r));
});
