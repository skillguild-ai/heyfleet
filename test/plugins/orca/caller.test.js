// Tests for which Orca chat calls (issue 17.1): plugins/orca/lib/caller.js
// resolveCaller({ env, home, orca }).
// Requirement: work/issue-17-orca-plugin/interface.md
//   D3 the bot comes from Orca: the chat's own bot folder workspace in
//      `orca worktree ps` with parentPaneKey null; a worker (parentPaneKey
//      set), a chat id the listing does not show, or no ORCA_AGENT_SESSION_ID:
//      no identity;
//   D2 the chat `orca bot chats --bot <id> --json` marks home: true is the
//      bot's Home Chat;
//   AC6 Home Chat -> home; own non-home chat -> own; worker -> worker;
//      missing ORCA_AGENT_SESSION_ID, a value not in worktree ps, a chat in a
//      workspace that is not a bot home, or an orca call that fails -> none.
// Spec: specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Worker of an Orca bot"); design.md "Each plugin" (Orca).
//
// The orca CLI is a stand-in (helpers fakeOrca) answering in the shapes
// interface.md gives; bot folders are real files in a scratch home.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveCaller } from '../../../plugins/orca/lib/caller.js';
import { scratch } from '../../core/helpers/procs.js';
import {
  KB_ID, BF_ID, HOME_S, OWN_S, WORKER_S, BF_S, PROJECT_S, UNKNOWN_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca,
} from './helpers.js';

function world(t, { ps, chats } = {}) {
  const s = scratch(t, 'orca-caller-');
  const home = path.join(s.dir, 'home');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const bf = makeBotFolder(home, 'bot-father', BF_ID);
  const project = path.join(s.dir, 'projects', 'app');
  const defaultPs = psOf([
    botHome(kb.path, 'kb', [ownChat(HOME_S), ownChat(OWN_S), workerChat(WORKER_S)]),
    botHome(bf.path, 'Bot Father', [ownChat(BF_S)]),
    { path: project, botHome: false, bot: null, agents: [ownChat(PROJECT_S)] },
  ]);
  const kbChats = chatsOf('kb', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
  const bfChats = chatsOf('Bot Father', [{ id: BF_S, home: true }]);
  const fake = fakeOrca({
    ps: ps ?? defaultPs,
    chats: chats ?? { [KB_ID]: kbChats, kb: kbChats, [BF_ID]: bfChats, 'bot-father': bfChats },
  });
  const resolve = (env) => resolveCaller({ env, home, orca: fake.orca });
  return { s, home, kb, bf, fake, resolve };
}

const env = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });

test('AC6 the Home Chat of kb is kind home, with its chat id and kb', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(HOME_S));
  assert.deepEqual(r, { kind: 'home', chatId: HOME_S, bot: { name: 'kb', id: KB_ID, path: w.kb.path } });
});

test('AC6 Bot Father\'s Home Chat is kind home for bot-father (its folder name, not "Bot Father")', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(BF_S));
  assert.deepEqual(r, { kind: 'home', chatId: BF_S, bot: { name: 'bot-father', id: BF_ID, path: w.bf.path } });
});

test('AC6 another own chat of kb is kind own, with its chat id and kb', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(OWN_S));
  assert.deepEqual(r, { kind: 'own', chatId: OWN_S, bot: { name: 'kb', id: KB_ID, path: w.kb.path } });
});

test('AC6 a worker of kb (parentPaneKey set) is kind worker', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(WORKER_S));
  assert.equal(r.kind, 'worker');
});

test('AC6 no ORCA_AGENT_SESSION_ID, or an empty one: kind none with no chat and no bot', async (t) => {
  const w = world(t);
  for (const e of [{ PATH: '/usr/bin:/bin' }, env(''), {}]) {
    const r = await w.resolve(e);
    assert.deepEqual(r, { kind: 'none', chatId: null, bot: null }, JSON.stringify(e));
  }
});

test('AC6 a chat id worktree ps does not show is kind none', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(UNKNOWN_S));
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('AC6 a chat in a workspace that is not a bot home is kind none', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(PROJECT_S));
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('AC6 a chat listed under a bot home whose folder has no bot.json is kind none', async (t) => {
  const s = scratch(t, 'orca-caller-');
  const home = path.join(s.dir, 'home');
  const kb = makeBotFolder(home, 'kb', KB_ID, { botJson: null });
  const fake = fakeOrca({
    ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]),
    chats: { [KB_ID]: chatsOf('kb', [{ id: HOME_S, home: true }]) },
  });
  const r = await resolveCaller({ env: env(HOME_S), home, orca: fake.orca });
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('AC6 an orca call that fails gives kind none: ps rejects, ps answers ok false, bot chats rejects or answers ok false', async (t) => {
  const failures = [
    ['worktree ps rejects', { ps: new Error('orca: not running') }],
    ['worktree ps answers ok false', { ps: { ok: false, error: { code: 'runtime_error', message: 'no runtime' } } }],
    ['bot chats rejects', { chats: { [KB_ID]: new Error('orca: timed out'), kb: new Error('orca: timed out') } }],
    ['bot chats answers ok false', { chats: { [KB_ID]: { ok: false, error: { code: 'not_found' } }, kb: { ok: false, error: { code: 'not_found' } } } }],
  ];
  for (const [what, opts] of failures) {
    await t.test(what, async (st) => {
      const w = world(st, opts);
      for (const id of [HOME_S, OWN_S]) {
        const r = await w.resolve(env(id));
        assert.equal(r.kind, 'none', `${what}: ${id}`);
        assert.equal(r.bot, null, `${what}: ${id}`);
      }
    });
  }
});

test('AC6 the calls made are worktree ps and bot chats for the bot\'s id', async (t) => {
  const w = world(t);
  await w.resolve(env(OWN_S));
  const calls = w.fake.calls.map((c) => c.filter((x) => x !== '--json'));
  assert.ok(calls.some((c) => c[0] === 'worktree' && c[1] === 'ps'), JSON.stringify(calls));
  assert.ok(calls.some((c) => c[0] === 'bot' && c[1] === 'chats' && c.includes('--bot') && c[c.indexOf('--bot') + 1] === KB_ID), JSON.stringify(calls));
});
