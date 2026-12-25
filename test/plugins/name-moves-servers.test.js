// "A name that moves is said on both sides" through each tool server, end to
// end over MCP: core/tool-server.js (Claude Code, Codex, GitHub Copilot),
// plugins/antigravity/scripts/server.js and plugins/orca/bin/server.js. Each
// passes a reader of the real chats.log in its identity folder to the tools.
// Written from the requirement, not from the code: spec identity-and-friends
// "A name that moves is said on both sides" (openspec/changes/
// hand-over-jobs-with-trust-per-friend/specs/identity-and-friends/spec.md),
// scenarios "The name moves", "The chat that lost it asks", "A named chat of
// an Orca bot" and "No title in an answer"; harness-plugins "An answer fits
// the chat that asked" for the chat that lost its name and for a worker of an
// Orca bot; design decisions 39, 41 and 42 of that change.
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
import { issueTicket, chatIdentity } from '../../core/chats.js';
import { localTime } from '../../core/sent.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE } from '../core/helpers/messages.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS } from './antigravity/helpers.js';
import {
  KQ_ID, HOME_S, OWN_S, OWN2_S, WORKER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca, orcaStore, orcaDir, holdHome, within,
} from './orca/helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const textOf = (result) => result.content.map((c) => c.text).join('');

// The texts of the requirement (exact).
const tookText = (pair, old, since) =>
  `${pair} was held by chat ${old} since ${localTime(since)}. It now belongs to this chat, and chat ${old} receives nothing under it any more.`;
const lostText = (pair, to, when) => `${pair} moved from this chat to chat ${to} at ${localTime(when)}.`;
const NO_INBOX = 'this chat has no name, so it has no inbox.';

function assertNoHint(text, what) {
  assert.doesNotMatch(text, /\bwhoami\b/i, `${what} names whoami: ${text}`);
  assert.doesNotMatch(text, /\b(?:set|take|choose|pick|give)\b[^.\n]*\bname\b/i, `${what} says to take a name: ${text}`);
}

const setAtOf = (store, chat) => store.db.prepare('SELECT set_at FROM chats WHERE chat_id = ?').get(chat)?.set_at ?? null;

// The line of chats.log in `dir` that moves `pair` from `from` to `to`, and its time.
function moveIn(dir, pair, from, to) {
  const file = path.join(dir, 'chats.log');
  assert.ok(fs.existsSync(file), `chats.log is in the identity folder ${dir}`);
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((l) => l.endsWith(` ${pair} moved from chat ${from} to chat ${to}`));
  assert.equal(lines.length, 1, `one line moves ${pair} from ${from} to ${to}: ${text}`);
  const when = Date.parse(lines[0].split(' ')[0]);
  assert.ok(Number.isFinite(when), `the line starts with an ISO time: ${lines[0]}`);
  return { text, when };
}

// One tool server of `harness` on h's home, closed when the test ends.
async function serve(t, h, harness) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  let server;
  if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home: h.home,
      env: {},
      parentExecutable: APP_LS,
      input,
      output,
      pubsub: h.mail.client(`${harness}-server`),
      tokens: h.tokens,
      certs,
      submitTimeoutMs: 300,
      pollMs: 20,
      takeoverMs: 600_000,
      renewMs: 50,
      leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({
      harness,
      home: h.home,
      input,
      output,
      pubsub: h.mail.client(`${harness}-server`),
      tokens: h.tokens,
      certs,
      mailroom: { ...FAST, onError: () => {} },
      submitTimeoutMs: 300,
    });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

// Three chats of each app, by the ids its hooks give.
const CHATS = {
  'claude-code': ['5f0c2a8e-1b7d-4c1e-9a3f-0000000000a1', '5f0c2a8e-1b7d-4c1e-9a3f-0000000000a2', '5f0c2a8e-1b7d-4c1e-9a3f-0000000000a3'],
  codex: ['019b2e3a-7c41-7d22-9e10-0000000000b1', '019b2e3a-7c41-7d22-9e10-0000000000b2', '019b2e3a-7c41-7d22-9e10-0000000000b3'],
  copilot: ['7d3e1f20-44aa-4c2b-8e9d-0000000000c1', '7d3e1f20-44aa-4c2b-8e9d-0000000000c2', '7d3e1f20-44aa-4c2b-8e9d-0000000000c3'],
  antigravity: ['a9c4e7b2-1d3f-4e5a-b6c7-0000000000d1', 'a9c4e7b2-1d3f-4e5a-b6c7-0000000000d2', 'a9c4e7b2-1d3f-4e5a-b6c7-0000000000d3'],
};

for (const harness of Object.keys(CHATS)) {
  const [C1, C2, C3] = CHATS[harness];
  test(`${harness}: chat 2 takes kq from chat 1 and is told who held it since when; chat 1's inbox and whoami then say where it went; chats.log has the line`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const client = await serve(t, h, harness);
    const store = h.openOf(harness);
    // Each call carries a fresh ticket of its chat, as the app's hook gives it.
    const call = async (tool, chat, args = {}) => {
      const r = await client.call(tool, { ...args, chat_ticket: issueTicket(store, { chat }) });
      assert.notEqual(r.isError, true, `${tool} ${JSON.stringify(args)} from ${chat}: ${textOf(r)}`);
      return textOf(r);
    };

    const first = await call('whoami', C1, { name: 'kq' });
    const since = setAtOf(store, C1);
    assert.equal(typeof since, 'number', 'set-up: chat 1 holds kq/home with a set_at');
    const took = await call('whoami', C2, { name: 'kq' });
    assert.equal(took, `${first}\n${tookText('kq/home', C1, since)}`);
    assert.deepEqual(chatIdentity(store, C2), { bot: 'kq', name: 'home' });

    const { when } = moveIn(h.dir(harness), 'kq/home', C1, C2);
    const nameless = await call('whoami', C3);
    for (let n = 1; n <= 2; n += 1) {
      const inbox = await call('inbox', C1);
      assert.equal(inbox, `${NO_INBOX} ${lostText('kq/home', C2, when)}`, `inbox, call ${n}`);
      const who = await call('whoami', C1);
      assert.equal(who, `${nameless}\n${lostText('kq/home', C2, when)}`, `whoami, call ${n}`);
      assertNoHint(inbox, 'inbox');
      assertNoHint(who, 'whoami');
    }
    assert.ok(!nameless.includes('moved'), `a chat that never held a name is told nothing: ${nameless}`);
  });
}

// ------------------------------------------------------------ Orca

const TITLES = ['Release notes', 'Weekly review'];
const chatEnv = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });

// A home set up for orca with the Orca bot kq: its Home Chat (holding
// kq/home), two other chats of kq whose titles in Orca are TITLES, and a
// worker. inOrca(id) opens the tool server of that Orca chat.
async function orcaWorld(t) {
  const s = scratch(t, 'name-moves-orca-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  ctx.lease.release();
  const chats = chatsOf('kq', [
    { id: HOME_S, home: true },
    { id: OWN_S, home: false, title: TITLES[0] },
    { id: OWN2_S, home: false, title: TITLES[1] },
  ]);
  const { orca } = fakeOrca({
    ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), ownChat(OWN2_S), workerChat(WORKER_S)])]),
    chats: { [KQ_ID]: chats, kq: chats },
  });
  const inOrca = async (id) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const server = await startOrcaToolServer({ home, env: chatEnv(id), orca, input, output, submitTimeoutMs: 300 });
    t.after(async () => {
      client.end();
      await within(server.closed, 10_000, 'the Orca tool server to close');
    });
    await client.initialize();
    return client;
  };
  return { home, store: ctx.store, inOrca };
}

test('orca: a named chat of kq moves between two chats of kq; both are told, each naming the other by its Orca chat id, with no title; the Home Chat keeps kq/home', T, async (t) => {
  const w = await orcaWorld(t);
  const [a, b, homeChat] = [await w.inOrca(OWN_S), await w.inOrca(OWN2_S), await w.inOrca(HOME_S)];
  const texts = [];
  const ok = async (client, tool, args = {}) => {
    const r = await client.call(tool, args);
    assert.notEqual(r.isError, true, `${tool} ${JSON.stringify(args)}: ${textOf(r)}`);
    texts.push(textOf(r));
    return textOf(r);
  };
  // Today's answers to an own chat of kq that holds no name, before any move.
  const namelessWho = await ok(a, 'whoami');
  const homeWho = await ok(homeChat, 'whoami');

  // kq/home belongs to the Home Chat and does not move.
  const refused = await b.call('whoami', { name: 'kq' });
  assert.equal(refused.isError, true, `set-up: another chat cannot take kq/home: ${textOf(refused)}`);
  texts.push(textOf(refused));

  const first = await ok(a, 'whoami', { name: 'kq', chat: 'review' });
  const since = setAtOf(w.store, OWN_S);
  assert.equal(typeof since, 'number', 'set-up: chat A holds kq/review with a set_at');
  const took = await ok(b, 'whoami', { name: 'kq', chat: 'review' });
  assert.equal(took, `${first}\n${tookText('kq/review', OWN_S, since)}`);
  assert.deepEqual(chatIdentity(w.store, OWN2_S), { bot: 'kq', name: 'review' });

  const { text: log, when } = moveIn(orcaDir(w.home), 'kq/review', OWN_S, OWN2_S);
  assert.ok(!log.includes('kq/home'), `kq/home never moved: ${log}`);
  for (let n = 1; n <= 2; n += 1) {
    const inbox = await ok(a, 'inbox');
    assert.equal(inbox, `${NO_INBOX} ${lostText('kq/review', OWN2_S, when)}`, `inbox, call ${n}`);
    const who = await ok(a, 'whoami');
    assert.equal(who, `${namelessWho}\n${lostText('kq/review', OWN2_S, when)}`, `whoami, call ${n}`);
    assertNoHint(inbox, 'inbox');
    assertNoHint(who, 'whoami');
  }

  assert.equal(await ok(homeChat, 'whoami'), homeWho, 'the Home Chat is told nothing');
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'kq/home stays with the Home Chat');
  for (const text of texts) for (const title of TITLES) assert.ok(!text.includes(title), `no answer contains the title "${title}": ${text}`);
});

test("orca: a worker of kq is told nothing of a move; its answers are today's worker answers", T, async (t) => {
  const plain = await orcaWorld(t);
  const moved = await orcaWorld(t);
  const a = await moved.inOrca(OWN_S);
  const b = await moved.inOrca(OWN2_S);
  assert.notEqual((await a.call('whoami', { name: 'kq', chat: 'review' })).isError, true, 'set-up: A takes kq/review');
  assert.notEqual((await b.call('whoami', { name: 'kq', chat: 'review' })).isError, true, 'set-up: B takes it from A');
  moveIn(orcaDir(moved.home), 'kq/review', OWN_S, OWN2_S);

  const today = await plain.inOrca(WORKER_S);
  const worker = await moved.inOrca(WORKER_S);
  for (const [tool, args] of [['whoami', {}], ['inbox', {}], ['whoami', { name: 'kq', chat: 'review' }]]) {
    const answer = await worker.call(tool, args);
    assert.deepEqual(answer, await today.call(tool, args), `${tool} ${JSON.stringify(args)}: today's worker answer`);
    for (const id of [OWN_S, OWN2_S]) assert.ok(!textOf(answer).includes(id), `${tool}: names no chat: ${textOf(answer)}`);
    for (const title of TITLES) assert.ok(!textOf(answer).includes(title), `${tool}: no title: ${textOf(answer)}`);
  }
  assert.deepEqual(chatIdentity(moved.store, OWN2_S), { bot: 'kq', name: 'review' }, 'the worker moved nothing');
});
