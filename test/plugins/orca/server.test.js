// Tests for the Orca bots' tool server: plugins/orca/bin/server.js
// startOrcaToolServer({ home, env, orca, input, output, submitTimeoutMs }).
// Requirement:
//   - every existing Orca bot holds <bot>/home under orca-home:<bot>; inbox
//     from the chat `orca bot chats` marks home: true reads that bot's home
//     notices;
//   - identity from Orca only: the Home Chat reports <bot>/home and another
//     chat name is refused; another own chat sets <bot>/<name> once, and
//     `home` or no chat name is refused there; another bot name is refused;
//     a worker, a chat id the listing does not show, or no
//     ORCA_AGENT_SESSION_ID: no identity (whoami reports none and sets none,
//     inbox refused and consumes nothing, send only with from and reply_to);
//   - the five tools; identity from ORCA_AGENT_SESSION_ID and the orca seam
//     only, any chat_ticket, chat id or identity field in the arguments
//     ignored; two own chats at once each read only their own notices;
//   - the tool server never takes the mailroom lease and never talks to
//     Google; a send writes the outbox and waits for the mailroom.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenarios "Worker of an Orca bot", "Orca bot sends"), "The same tools
//   everywhere"; openspec/specs/identity-and-friends/spec.md "A chat's identity, set
//   once with whoami".
//
// The home has identity A (helpers orcaStore with identity), B and C friends,
// notices stored through receiveBatch; the home rows are written with core
// setChat as the mailroom's syncHomes leaves them; the orca CLI is a
// stand-in (helpers fakeOrca). Several servers run on one home at once, one
// per Orca chat, as Orca runs one per chat.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { chatIdentity, issueTicket } from '../../../core/chats.js';
import { listUnread } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { notSetUp } from '../../core/helpers/not-set-up.js';
import { fakeHolder } from '../../core/helpers/peers.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S, WORKER_S, HELPER_S, PROJECT_S, UNKNOWN_S, TOOL_NAMES, WRAP,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca, orcaStore, holdHome,
  leaseHolder, noticeRows, within, listTree,
} from './helpers.js';

const ADDRESS = 'owner/mac-a/orca';
const B_KQ = 'owner/mac-b/codex/kq-b'; // B's card address (helpers/messages.js ADDRESS) and a bot
const NOT_SET_UP = notSetUp('orca');
// After the first round of live checks (2026-12-26), Orca lists the three
// choice tools beside the five tools.
const ON_TOOLS = [...TOOL_NAMES, 'choice_press', 'choice_state', 'show_choice'].sort();

// A home set up for orca with kq and shop-helper as Orca bots, notices seeded
// (real clock: the server reads Date.now), and the seed lease released, so no
// one holds the lease.
async function world(t, { seed = [], orcaOptions } = {}) {
  const s = scratch(t, 'orca-srv-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'shop-helper');
  const made = seed.length ? await ctx.seed(seed, { now: base + 1000 }) : [];
  ctx.lease.release();
  const project = path.join(s.dir, 'projects', 'app');
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }, { id: OWN2_S, home: false }]);
  const helperChats = chatsOf('Shop Helper', [{ id: HELPER_S, home: true }]);
  const fake = fakeOrca(
    orcaOptions ?? {
      ps: psOf([
        botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), ownChat(OWN2_S), workerChat(WORKER_S)]),
        botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S)]),
        { path: project, botHome: false, bot: null, agents: [ownChat(PROJECT_S)] },
      ]),
      chats: { [KQ_ID]: kqChats, kq: kqChats, [HELPER_ID]: helperChats, 'shop-helper': helperChats },
    },
  );
  // One tool server for one Orca chat (env), closed when the test ends.
  const serve = async (env, { orca = fake.orca, submitTimeoutMs = 300, at = home } = {}) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 15_000 });
    const server = await startOrcaToolServer({ home: at, env, orca, input, output, submitTimeoutMs });
    t.after(async () => {
      client.end();
      await within(server.closed, 5000, 'the tool server to close');
    });
    await client.initialize();
    return client;
  };
  return { s, home, ctx, store: ctx.store, kq, helper, fake, made, serve };
}

const chatEnv = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });
const textOf = (result) => result.content.map((c) => c.text).join('');

// ------------------------------------------------------------ not set up, the tools

test('the five tools and the three choice tools are listed; not set up, each call answers the setup line as an error and nothing is created', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'orca-srv-');
  const home = path.join(s.dir, 'bare');
  fs.mkdirSync(home);
  makeBotFolder(home, 'kq', KQ_ID);
  const before = listTree(home);
  const fake = fakeOrca({ ps: psOf([botHome(path.join(home, '.orca', 'bots', 'kq'), 'kq', [ownChat(HOME_S)])]), chats: { [KQ_ID]: chatsOf('kq', [{ id: HOME_S, home: true }]) } });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startOrcaToolServer({ home, env: chatEnv(HOME_S), orca: fake.orca, input, output, submitTimeoutMs: 300 });
  try {
    await client.initialize();
    assert.deepEqual((await client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
    for (const [tool, args] of [['whoami', {}], ['whoami', { bot: 'kq' }], ['send', { to: B_KQ, body: 'x' }], ['inbox', {}], ['friends', {}]]) {
      const r = await client.call(tool, args);
      assert.equal(r.isError, true, `${tool}: isError`);
      assert.equal(textOf(r), NOT_SET_UP, tool);
    }
  } finally {
    client.end();
    await within(server.closed, 5000, 'closed');
  }
  assert.deepEqual(listTree(home), before, 'nothing created under home');
  assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on the output');
});

test('set up: the five tools and the three choice tools are listed', { timeout: 30_000 }, async (t) => {
  const w = await world(t);
  const client = await w.serve(chatEnv(HOME_S));
  assert.deepEqual((await client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
});

// ------------------------------------------------------------ the Home Chat

test('the Home Chat of kq is kq/home without whoami; whoami with kq reports it; another chat name or bot is refused', { timeout: 30_000 }, async (t) => {
  const w = await world(t);
  const home = await w.serve(chatEnv(HOME_S));

  const plain = await home.call('whoami', {});
  assert.notEqual(plain.isError, true);
  assert.ok(textOf(plain).includes(`${ADDRESS}/kq/home`), textOf(plain));

  const withBot = await home.call('whoami', { bot: 'kq' });
  assert.notEqual(withBot.isError, true, textOf(withBot));
  assert.ok(textOf(withBot).includes(`${ADDRESS}/kq/home`), textOf(withBot));

  for (const args of [{ bot: 'kq', chat: 'review' }, { bot: 'ops' }, { bot: 'ops', chat: 'home' }]) {
    const r = await home.call('whoami', args);
    assert.equal(r.isError, true, `refused: ${JSON.stringify(args)}: ${textOf(r)}`);
  }
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'kq/home stays with the fixed key');
  assert.equal(chatIdentity(w.store, HOME_S), null, 'no row under the Home Chat\'s own id');
  assert.equal(chatIdentity(w.store, 'orca-home:ops'), null);
});

// The default fallback is main; config.json names another.
test('with fallback shop-helper in config.json its Home Chat is shop-helper/home and reads the notices for names nobody holds', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { seed: [{ n: 1, toBot: 'kx', body: 'for a bot nobody runs' }] });
  const configFile = path.join(w.home, '.heyfleet', 'orca', 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, fallback: 'shop-helper' }, null, 2) + '\n');
  const helper = await w.serve(chatEnv(HELPER_S));
  assert.ok((await helper.text('whoami', {})).includes(`${ADDRESS}/shop-helper/home`));
  const read = await helper.text('inbox', {});
  assert.ok(read.includes('for a bot nobody runs'), read);
  assert.ok(read.includes('for kx'), `names the addressee: ${read}`);
});

// ------------------------------------------------------------ two own chats at once

test('two own chats at once: one sets kq/review, the other is kq/home; each inbox returns only its own notices', { timeout: 30_000 }, async (t) => {
  const w = await world(t, {
    seed: [
      { n: 1, toBot: 'kq', toChat: 'review', body: 'for the review chat' },
      { n: 2, toBot: 'kq', body: 'for the home chat' },
    ],
  });
  const home = await w.serve(chatEnv(HOME_S));
  const review = await w.serve(chatEnv(OWN_S));

  const set = await review.call('whoami', { bot: 'kq', chat: 'review' });
  assert.notEqual(set.isError, true, textOf(set));
  assert.ok(textOf(set).includes(`${ADDRESS}/kq/review`), textOf(set));
  assert.deepEqual(chatIdentity(w.store, OWN_S), { bot: 'kq', name: 'review' }, 'the Orca chat id holds kq/review');
  assert.ok((await home.text('whoami', {})).includes(`${ADDRESS}/kq/home`), 'the Home Chat is still kq/home');
  assert.ok((await review.text('whoami', {})).includes(`${ADDRESS}/kq/review`));

  const reviewRead = await review.text('inbox', {});
  assert.ok(reviewRead.includes('for the review chat'), reviewRead);
  assert.ok(!reviewRead.includes('for the home chat'), reviewRead);
  assert.ok(reviewRead.includes(WRAP), 'wrapped as outside information');

  const homeRead = await home.text('inbox', {});
  assert.ok(homeRead.includes('for the home chat'), homeRead);
  assert.ok(!homeRead.includes('for the review chat'), homeRead);

  assert.ok(!(await review.text('inbox', {})).includes('for the review chat'), 'read once');
});

test('a chat that holds kq/review asking for kq/other or another bot is refused and keeps kq/review', { timeout: 30_000 }, async (t) => {
  const w = await world(t);
  const review = await w.serve(chatEnv(OWN_S));
  assert.notEqual((await review.call('whoami', { bot: 'kq', chat: 'review' })).isError, true);
  for (const args of [{ bot: 'kq', chat: 'other' }, { bot: 'kq' }, { bot: 'ops', chat: 'review' }]) {
    const r = await review.call('whoami', args);
    assert.equal(r.isError, true, `refused: ${JSON.stringify(args)}: ${textOf(r)}`);
  }
  assert.deepEqual(chatIdentity(w.store, OWN_S), { bot: 'kq', name: 'review' });
});

test('an own chat with no name yet: whoami with no chat name, with home, or with another bot is refused and sets nothing', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { seed: [{ n: 1, toBot: 'kq', body: 'home only' }] });
  const own = await w.serve(chatEnv(OWN2_S));
  for (const args of [{ bot: 'kq' }, { bot: 'kq', chat: 'home' }, { bot: 'ops', chat: 'review' }, { bot: 'shop-helper', chat: 'x' }]) {
    const r = await own.call('whoami', args);
    assert.equal(r.isError, true, `refused: ${JSON.stringify(args)}: ${textOf(r)}`);
  }
  assert.equal(chatIdentity(w.store, OWN2_S), null, 'no identity set');
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'kq/home did not move');
  assert.equal(chatIdentity(w.store, 'orca-home:ops'), null);
  assert.match(await own.text('inbox', {}), /no name/i);
  assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'nothing consumed');
});

// ------------------------------------------------------------ identity from Orca only

test('a chat_ticket, chat id or identity field in the arguments is ignored', { timeout: 30_000 }, async (t) => {
  const w = await world(t, {
    seed: [
      { n: 1, toBot: 'kq', toChat: 'review', body: 'for the review chat' },
      { n: 2, toBot: 'kq', body: 'for the home chat' },
    ],
  });
  const review = await w.serve(chatEnv(OWN_S));
  assert.notEqual((await review.call('whoami', { bot: 'kq', chat: 'review' })).isError, true);

  // The Home Chat passes a ticket issued for the review chat and its id.
  const home = await w.serve(chatEnv(HOME_S));
  const ticket = issueTicket(w.store, { chat: OWN_S });
  const read = await home.text('inbox', { chat_ticket: ticket, chat: OWN_S, chat_id: OWN_S, orcaSessionId: OWN_S });
  assert.ok(read.includes('for the home chat'), read);
  assert.ok(!read.includes('for the review chat'), `the review chat's notice is not read: ${read}`);

  // A worker passes a ticket and identity fields: still no identity.
  const worker = await w.serve(chatEnv(WORKER_S));
  const ticket2 = issueTicket(w.store, { chat: OWN_S });
  const who = await worker.call('whoami', { bot: 'kq', chat: 'other', chat_ticket: ticket2, chat_id: OWN_S, identity: { bot: 'kq', name: 'review' } });
  assert.equal(who.isError, true, textOf(who));
  assert.match(textOf(who), /no identity/i);
  assert.match(await worker.text('inbox', { chat_ticket: issueTicket(w.store, { chat: OWN_S }), chat: OWN_S }), /no identity/i);
  assert.deepEqual(chatIdentity(w.store, OWN_S), { bot: 'kq', name: 'review' });
  assert.equal(chatIdentity(w.store, WORKER_S), null);
  assert.equal(listUnread(w.store, { chat: OWN_S }).length, 1, 'the review chat\'s notice is still unread');
});

// ------------------------------------------------------------ workers and chats with no identity

// Spec scenario "Worker of an Orca bot".
test('a worker of kq: whoami with kq refused (no identity, none set), inbox refused and consumes nothing, send only with from and reply_to', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { seed: [{ n: 1, toBot: 'kq', body: 'for kq home' }] });
  const worker = await w.serve(chatEnv(WORKER_S));

  const who = await worker.call('whoami', { bot: 'kq' });
  assert.equal(who.isError, true, textOf(who));
  assert.match(textOf(who), /no identity/i);
  assert.match(await worker.text('whoami', {}), /no identity/i);
  assert.equal(chatIdentity(w.store, WORKER_S), null);
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'kq/home did not move');

  assert.match(await worker.text('inbox', {}), /no identity/i);
  assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'nothing consumed');

  const noReply = await worker.call('send', { from: 'kq', to: B_KQ, body: 'done' });
  assert.equal(noReply.isError, true, textOf(noReply));
  assert.match(textOf(noReply), /reply_to/);
  assert.deepEqual(noticeRows(w.store), [], 'no outbox row');

  const sent = await worker.call('send', { from: 'kq', to: B_KQ, body: 'checked, all good', reply_to: `${ADDRESS}/kq/home` });
  assert.notEqual(sent.isError, true, textOf(sent));
  const rows = noticeRows(w.store);
  assert.equal(rows.length, 1, 'an outbox row is written');
  assert.deepEqual(
    { fromBot: rows[0].payload.fromBot, toBot: rows[0].payload.toBot, replyTo: rows[0].payload.replyTo, body: rows[0].payload.body },
    { fromBot: 'kq', toBot: 'kq-b', replyTo: `${ADDRESS}/kq/home`, body: 'checked, all good' },
  );
});

test('no identity: no ORCA_AGENT_SESSION_ID, a chat id worktree ps does not show, a chat outside a bot home, or an orca that fails', { timeout: 60_000 }, async (t) => {
  const cases = [
    ['no ORCA_AGENT_SESSION_ID', { PATH: '/usr/bin:/bin' }, {}],
    ['a chat id not listed', chatEnv(UNKNOWN_S), {}],
    ['a chat in a project worktree', chatEnv(PROJECT_S), {}],
    ['orca rejects', chatEnv(HOME_S), { orca: async () => { throw new Error('orca: not running'); } }],
  ];
  for (const [what, env, opts] of cases) {
    await t.test(what, async (st) => {
      const w = await world(st, { seed: [{ n: 1, toBot: 'kq', body: 'for kq home' }] });
      const chat = await w.serve(env, opts);
      const who = await chat.call('whoami', { bot: 'kq' });
      assert.notEqual(who.isError, true, `${what}: ${textOf(who)}`);
      assert.match(textOf(who), /no identity/i);
      assert.match(await chat.text('whoami', {}), /no name/i);
      assert.match(await chat.text('inbox', {}), /no name/i);
      assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'nothing consumed');
      const rows = w.store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { chat_id: 'orca-home:kq', bot: 'kq', name: 'home' },
        { chat_id: 'orca-home:shop-helper', bot: 'shop-helper', name: 'home' },
      ], 'no chat row added or moved');
      const noReply = await chat.call('send', { from: 'kq', to: B_KQ, body: 'done' });
      assert.equal(noReply.isError, true);
      const sent = await chat.call('send', { from: 'kq', to: B_KQ, body: 'done', reply_to: `${ADDRESS}/kq/home` });
      assert.notEqual(sent.isError, true, textOf(sent));
      assert.equal(noticeRows(w.store).length, 1);
    });
  }
});

// ------------------------------------------------------------ the lease and the outbox

test('the tool server never takes the lease: a send waits for the Orca mailroom, then publishes through it', { timeout: 30_000 }, async (t) => {
  const w = await world(t);
  const home = await w.serve(chatEnv(HOME_S), { submitTimeoutMs: 300 });
  assert.equal(leaseHolder(w.store), null, 'set-up: no one holds the lease');

  // No mailroom running: the send stays in the outbox, outcome unknown.
  const first = await home.call('send', { to: B_KQ, body: 'done, see PR #4' });
  assert.notEqual(first.isError, true, textOf(first));
  assert.match(textOf(first), /^outcome unknown/, textOf(first));
  let rows = noticeRows(w.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending', 'left for the mailroom');
  assert.deepEqual(
    { fromBot: rows[0].payload.fromBot, toBot: rows[0].payload.toBot, replyTo: rows[0].payload.replyTo, body: rows[0].payload.body },
    { fromBot: 'kq', toBot: 'kq-b', replyTo: `${ADDRESS}/kq/home`, body: 'done, see PR #4' },
    'the Home Chat sends as kq, replies to kq/home',
  );
  await home.call('whoami', {});
  await home.call('inbox', {});
  await home.call('friends', {});
  assert.equal(leaseHolder(w.store), null, 'the tool server took no lease');

  // A mailroom (another process's lease holder) publishes the next one.
  const holder = fakeHolder(w.s, w.store, async ({ kind }) => (kind === 'notice' ? { status: 'published' } : { status: 'set-up' }));
  const home2 = await w.serve(chatEnv(HOME_S), { submitTimeoutMs: 5000 });
  const second = await home2.call('send', { to: B_KQ, body: 'second notice' });
  assert.notEqual(second.isError, true, textOf(second));
  assert.match(textOf(second), /^published/, textOf(second));
  holder.stop();
  rows = noticeRows(w.store);
  assert.equal(rows.at(-1).status, 'done');
});
