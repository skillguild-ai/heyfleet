// Tests for the Orca plugin's bot list and home rows (issue 17.1):
// plugins/orca/lib/bots.js HOME_KEY_PREFIX, homeKey, orcaBots, syncHomes.
// Requirement: work/issue-17-orca-plugin/interface.md
//   D1 an Orca bot's name is its folder under <home>/.orca/bots/; it exists
//      only when `orca worktree ps --json` lists that folder as a bot home
//      (botHome true, path exactly <home>/.orca/bots/<name>); its id is the
//      `id` in bot.json;
//   D2 every existing Orca bot holds <bot>/home under the fixed key
//      orca-home:<bot> (a row in the chats table);
//   AC4 orcaBots keeps only listed bot homes with a readable bot.json id and a
//      name [a-z0-9-]{1,32}; AC5 syncHomes.
// Spec: specs/identity-and-friends/spec.md "A chat's identity, set once with
//   whoami" (in Orca a bot's home chat is its Home Chat); design.md "Each
//   plugin" (Orca: which bot is which).
//
// ps answers are built by hand in the shape interface.md gives; the expected
// maps are written out from the folders the test makes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HOME_KEY_PREFIX, homeKey, orcaBots, syncHomes } from '../../../plugins/orca/lib/bots.js';
import { chatIdentity, setChat } from '../../../core/chats.js';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import {
  KB_ID, BF_ID, OPS_ID, KX_ID, HOME_S, OWN_S, WORKER_S, BF_S,
  makeBotFolder, psOf, botHome, ownChat, workerChat, botPath,
} from './helpers.js';

const asObject = (map) => {
  assert.ok(map instanceof Map, 'orcaBots gives a Map');
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
};

test('AC5 homeKey is orca-home: plus the bot name', () => {
  assert.equal(HOME_KEY_PREFIX, 'orca-home:');
  assert.equal(homeKey('kb'), 'orca-home:kb');
  assert.equal(homeKey('bot-father'), 'orca-home:bot-father');
});

// ------------------------------------------------------------ orcaBots (AC4)

test('AC4 orcaBots keeps the listed bot homes with a bot.json id, keyed by folder name (Bot Father shown as "Bot Father" is bot-father)', (t) => {
  const s = scratch(t, 'orca-bots-');
  const home = path.join(s.dir, 'home');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const bf = makeBotFolder(home, 'bot-father', BF_ID);
  const ps = psOf([
    botHome(kb.path, 'kb', [ownChat(HOME_S), workerChat(WORKER_S)]),
    botHome(bf.path, 'Bot Father', [ownChat(BF_S)]),
  ]);
  assert.deepEqual(asObject(orcaBots({ ps, home })), {
    'bot-father': { name: 'bot-father', id: BF_ID, path: bf.path },
    kb: { name: 'kb', id: KB_ID, path: kb.path },
  });
});

test('AC4 orcaBots skips an unlisted folder, a project worktree, paths not directly under <home>/.orca/bots/, a folder without bot.json, an unreadable bot.json and a bad name', (t) => {
  const s = scratch(t, 'orca-bots-');
  const home = path.join(s.dir, 'home');
  const other = path.join(s.dir, 'other-home');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  makeBotFolder(home, 'old-bot', OPS_ID); // an archived-looking leftover: not listed
  const noJson = makeBotFolder(home, 'no-json', KX_ID, { botJson: null });
  const badJson = makeBotFolder(home, 'bad-json', KX_ID, { botJson: '{ not json' });
  const noId = makeBotFolder(home, 'no-id', KX_ID, { botJson: { name: 'no-id' } });
  const badName = makeBotFolder(home, 'Big_Bot', KX_ID);
  const longName = makeBotFolder(home, 'a'.repeat(33), KX_ID);
  const nested = path.join(kb.path, 'sub');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'bot.json'), JSON.stringify({ id: KX_ID }));
  const elsewhere = makeBotFolder(other, 'far', KX_ID); // another home's bots folder
  const project = path.join(s.dir, 'projects', 'app');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'bot.json'), JSON.stringify({ id: KX_ID }));

  const ps = psOf([
    botHome(kb.path, 'kb', [ownChat(HOME_S)]),
    { path: project, botHome: false, bot: null, agents: [ownChat(OWN_S)] },
    { path: botPath(home, 'project-like'), botHome: false, bot: null, agents: [] },
    botHome(nested, 'sub', []),
    botHome(elsewhere.path, 'far', []),
    botHome(noJson.path, 'no-json', []),
    botHome(badJson.path, 'bad-json', []),
    botHome(noId.path, 'no-id', []),
    botHome(badName.path, 'Big_Bot', []),
    botHome(longName.path, 'long', []),
  ]);
  assert.deepEqual(asObject(orcaBots({ ps, home })), { kb: { name: 'kb', id: KB_ID, path: kb.path } });
});

test('AC4 a listed folder whose bot.json is fine but whose entry is not a bot home is no bot', (t) => {
  const s = scratch(t, 'orca-bots-');
  const home = path.join(s.dir, 'home');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const ops = makeBotFolder(home, 'ops', OPS_ID);
  const ps = psOf([botHome(kb.path, 'kb'), { path: ops.path, botHome: false, bot: 'ops', agents: [] }]);
  assert.deepEqual([...orcaBots({ ps, home }).keys()], ['kb']);
});

test('AC4 no worktrees listed: no bots, even with bot folders on disk', (t) => {
  const s = scratch(t, 'orca-bots-');
  const home = path.join(s.dir, 'home');
  makeBotFolder(home, 'kb', KB_ID);
  assert.equal(orcaBots({ ps: psOf([]), home }).size, 0);
});

// ------------------------------------------------------------ syncHomes (AC5)

function storeIn(t) {
  const s = scratch(t, 'orca-sync-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  return { s, store };
}

const chatRows = (store) =>
  store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => ({ ...r }));

test('AC5 syncHomes gives each bot given the row orca-home:<bot> holding <bot>/home', (t) => {
  const { store } = storeIn(t);
  const bots = new Map([
    ['kb', { name: 'kb', id: KB_ID, path: '/h/.orca/bots/kb' }],
    ['bot-father', { name: 'bot-father', id: BF_ID, path: '/h/.orca/bots/bot-father' }],
  ]);
  syncHomes(store, bots);
  assert.deepEqual(chatIdentity(store, 'orca-home:kb'), { bot: 'kb', name: 'home' });
  assert.deepEqual(chatIdentity(store, 'orca-home:bot-father'), { bot: 'bot-father', name: 'home' });
  assert.deepEqual(chatRows(store).map((r) => r.chat_id), ['orca-home:bot-father', 'orca-home:kb']);
  // Again: the same rows, nothing added.
  syncHomes(store, bots);
  assert.deepEqual(chatRows(store), [
    { chat_id: 'orca-home:bot-father', bot: 'bot-father', name: 'home' },
    { chat_id: 'orca-home:kb', bot: 'kb', name: 'home' },
  ]);
});

test('AC5 syncHomes takes any iterable of { name }', (t) => {
  const { store } = storeIn(t);
  syncHomes(store, [{ name: 'ops' }, { name: 'kb' }]);
  assert.deepEqual(chatRows(store), [
    { chat_id: 'orca-home:kb', bot: 'kb', name: 'home' },
    { chat_id: 'orca-home:ops', bot: 'ops', name: 'home' },
  ]);
});

test('AC5 syncHomes removes orca-home: rows of bots no longer given and leaves named chats as they were', (t) => {
  const { store } = storeIn(t);
  syncHomes(store, [{ name: 'kb' }, { name: 'gone' }, { name: 'ops' }]);
  setChat(store, { chat: OWN_S, bot: 'kb', name: 'review' });
  setChat(store, { chat: OWN_S.replace(/2$/, '9'), bot: 'gone', name: 'review' });
  syncHomes(store, [{ name: 'kb' }, { name: 'bot-father' }]);
  assert.deepEqual(chatRows(store), [
    { chat_id: OWN_S, bot: 'kb', name: 'review' },
    { chat_id: OWN_S.replace(/2$/, '9'), bot: 'gone', name: 'review' },
    { chat_id: 'orca-home:bot-father', bot: 'bot-father', name: 'home' },
    { chat_id: 'orca-home:kb', bot: 'kb', name: 'home' },
  ].sort((a, b) => a.chat_id.localeCompare(b.chat_id)));
  assert.equal(chatIdentity(store, 'orca-home:gone'), null);
  assert.equal(chatIdentity(store, 'orca-home:ops'), null);
});

test('AC5 syncHomes with no bots removes every orca-home: row and nothing else', (t) => {
  const { store } = storeIn(t);
  syncHomes(store, [{ name: 'kb' }]);
  setChat(store, { chat: OWN_S, bot: 'kb', name: 'review' });
  syncHomes(store, new Map());
  assert.deepEqual(chatRows(store), [{ chat_id: OWN_S, bot: 'kb', name: 'review' }]);
});
