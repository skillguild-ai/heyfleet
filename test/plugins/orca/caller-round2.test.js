// More tests for which Orca chat calls:
// plugins/orca/lib/caller.js resolveCaller, and through the MCP tool server
// plugins/orca/bin/server.js startOrcaToolServer.
// Requirement:
//   kind home or own only when exactly one agent across the bot homes in
//      `worktree ps` has that orcaSessionId, its parentPaneKey is present and
//      exactly null, and a successful `bot chats --bot <id>` lists exactly one
//      chat with that id whose `home` is a boolean. Otherwise none (parent
//      missing; not in a successful bot chats list; home not a boolean; the
//      id twice, in one agents list or in two workspaces); worker stays for a
//      set parentPaneKey. Through the tool server such a chat cannot set
//      kb/review or read a notice (nothing is marked read).
// Spec: openspec/specs/identity-and-friends/spec.md "A chat's identity, set once with
//   whoami" (the value absent or ambiguous for a call: no identity).
//
// The orca CLI is a stand-in (helpers fakeOrca); listings are built by hand.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveCaller } from '../../../plugins/orca/lib/caller.js';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { chatIdentity, setChat } from '../../../core/chats.js';
import { listUnread } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  KB_ID, HELPER_ID, HOME_S, OWN_S, HELPER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, messageState, within,
} from './helpers.js';

const env = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });
const noParent = (id) => ({ orcaSessionId: id, agent: 'claude', status: 'idle' }); // no parentPaneKey at all

// Listings that are complete except for the one fault each case names.
function listings(home, { kbAgents, helperAgents, kbChats } = {}) {
  const kb = path.join(home, '.orca', 'bots', 'kb');
  const helper = path.join(home, '.orca', 'bots', 'shop-helper');
  const ps = psOf([
    botHome(kb, 'kb', kbAgents ?? [ownChat(HOME_S), ownChat(OWN_S)]),
    botHome(helper, 'Shop Helper', helperAgents ?? [ownChat(HELPER_S)]),
  ]);
  const kbList = kbChats ?? chatsOf('kb', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
  const helperList = chatsOf('Shop Helper', [{ id: HELPER_S, home: true }]);
  return { ps, chats: { [KB_ID]: kbList, kb: kbList, [HELPER_ID]: helperList, 'shop-helper': helperList } };
}

// A chats answer whose chat rows are written exactly as given (chatsOf adds defaults only).
const rawChats = (rows) => ({ ok: true, result: { bot: 'kb', chats: rows } });

const AMBIGUOUS = [
  ['the agent has no parentPaneKey', { kbAgents: [ownChat(HOME_S), noParent(OWN_S)] }],
  ['the chat is not in a successful bot chats list', { kbChats: chatsOf('kb', [{ id: HOME_S, home: true }]) }],
  ['bot chats lists it with home as a string', { kbChats: rawChats([{ id: HOME_S, home: true }, { id: OWN_S, home: 'false', title: 'x' }]) }],
  ['bot chats lists it with no home field', { kbChats: rawChats([{ id: HOME_S, home: true }, { id: OWN_S, title: 'x' }]) }],
  ['bot chats lists it with home null', { kbChats: rawChats([{ id: HOME_S, home: true }, { id: OWN_S, home: null }]) }],
  ['bot chats lists it twice', { kbChats: chatsOf('kb', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }, { id: OWN_S, home: false }]) }],
  ['the id is twice in one agents list', { kbAgents: [ownChat(HOME_S), ownChat(OWN_S), ownChat(OWN_S)] }],
  ['the id is in two workspaces', { kbAgents: [ownChat(HOME_S), ownChat(OWN_S)], helperAgents: [ownChat(HELPER_S), ownChat(OWN_S)] }],
];

// ------------------------------------------------------------ resolveCaller

test('the contrast: complete listings give own for OWN_S and home for HOME_S', async (t) => {
  const s = scratch(t, 'orca-caller2-');
  const home = path.join(s.dir, 'home');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  makeBotFolder(home, 'shop-helper', HELPER_ID);
  const fake = fakeOrca(listings(home));
  assert.deepEqual(await resolveCaller({ env: env(OWN_S), home, orca: fake.orca }), { kind: 'own', chatId: OWN_S, bot: { name: 'kb', id: KB_ID, path: kb.path } });
  assert.equal((await resolveCaller({ env: env(HOME_S), home, orca: fake.orca })).kind, 'home');
});

for (const [what, fault] of AMBIGUOUS) {
  test(`${what}: kind none`, async (t) => {
    const s = scratch(t, 'orca-caller2-');
    const home = path.join(s.dir, 'home');
    makeBotFolder(home, 'kb', KB_ID);
    makeBotFolder(home, 'shop-helper', HELPER_ID);
    const fake = fakeOrca(listings(home, fault));
    const r = await resolveCaller({ env: env(OWN_S), home, orca: fake.orca });
    assert.equal(r.kind, 'none', `${what}: ${JSON.stringify(r)}`);
    assert.equal(r.bot, null);
  });
}

test('the Home Chat with home not a boolean in bot chats: kind none', async (t) => {
  const s = scratch(t, 'orca-caller2-');
  const home = path.join(s.dir, 'home');
  makeBotFolder(home, 'kb', KB_ID);
  makeBotFolder(home, 'shop-helper', HELPER_ID);
  const fake = fakeOrca(listings(home, { kbChats: rawChats([{ id: HOME_S, home: 'true' }, { id: OWN_S, home: false }]) }));
  const r = await resolveCaller({ env: env(HOME_S), home, orca: fake.orca });
  assert.equal(r.kind, 'none', JSON.stringify(r));
});

// ------------------------------------------------------------ through the tool server

async function serverWorld(t, fault) {
  const s = scratch(t, 'orca-caller2-srv-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  makeBotFolder(home, 'kb', KB_ID);
  makeBotFolder(home, 'shop-helper', HELPER_ID);
  holdHome(ctx.store, 'kb');
  holdHome(ctx.store, 'shop-helper');
  const made = await ctx.seed([{ n: 1, toBot: 'kb', toChat: 'review', body: 'for the review chat' }], { now: base + 1000 });
  ctx.lease.release();
  const fake = fakeOrca(listings(home, fault));
  const serve = async (id) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 15_000 });
    const server = await startOrcaToolServer({ home, env: env(id), orca: fake.orca, input, output, submitTimeoutMs: 300 });
    t.after(async () => {
      client.end();
      await within(server.closed, 5000, 'the tool server to close');
    });
    await client.initialize();
    return client;
  };
  return { store: ctx.store, made, serve };
}

const textOf = (result) => result.content.map((c) => c.text).join('');

for (const [what, fault] of AMBIGUOUS.filter(([w]) => ['the agent has no parentPaneKey', 'the chat is not in a successful bot chats list', 'bot chats lists it with home as a string', 'the id is in two workspaces'].includes(w))) {
  test(`through MCP, ${what}: the chat cannot set kb/review, and a chat that held it cannot read its notice`, { timeout: 30_000 }, async (t) => {
    const w = await serverWorld(t, fault);
    const chat = await w.serve(OWN_S);
    const set = await chat.call('whoami', { bot: 'kb', chat: 'review' });
    assert.notEqual(set.isError, true, `not set, and no error: ${textOf(set)}`);
    assert.equal(chatIdentity(w.store, OWN_S), null, 'no identity set');

    // As if it had taken kb/review earlier: it still cannot read now.
    setChat(w.store, { chat: OWN_S, bot: 'kb', name: 'review' });
    const read = await chat.text('inbox', {});
    assert.match(read, /no identity/i, read);
    assert.ok(!read.includes('for the review chat'), 'the notice is not shown');
    assert.equal(messageState(w.store, w.made[0].id), 'unread', 'nothing marked read');
    assert.equal(listUnread(w.store, { chat: OWN_S }).length, 1);
  });
}
