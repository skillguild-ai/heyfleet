// Tests for which Orca chat calls: plugins/orca/lib/caller.js
// resolveCaller({ env, home, orca }).
// Requirement:
//   - the bot comes from Orca: the chat's own bot folder workspace in
//     `orca worktree ps` with parentPaneKey null; a worker (parentPaneKey
//     set), a chat id the listing does not show, or no ORCA_AGENT_SESSION_ID:
//     no identity;
//   - the chat `orca bot chats --bot <id> --json` marks home: true is the
//     bot's Home Chat;
//   - Home Chat -> home; own non-home chat -> own; worker -> worker;
//     missing ORCA_AGENT_SESSION_ID, a value not in worktree ps, a chat in a
//     workspace that is not a bot home, or an orca call that fails -> none.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Worker of an Orca bot"); docs/design.md "Each plugin" (Orca).
//
// The orca CLI is a stand-in (helpers fakeOrca) answering in the shapes
// that Orca gives; bot folders are real files in a scratch home.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveCaller } from '../../../plugins/orca/lib/caller.js';
import { scratch } from '../../core/helpers/procs.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, WORKER_S, HELPER_S, PROJECT_S, UNKNOWN_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca,
} from './helpers.js';

function world(t, { ps, chats } = {}) {
  const s = scratch(t, 'orca-caller-');
  const home = path.join(s.dir, 'home');
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  const project = path.join(s.dir, 'projects', 'app');
  const defaultPs = psOf([
    botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), workerChat(WORKER_S)]),
    botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S)]),
    { path: project, botHome: false, bot: null, agents: [ownChat(PROJECT_S)] },
  ]);
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
  const helperChats = chatsOf('Shop Helper', [{ id: HELPER_S, home: true }]);
  const fake = fakeOrca({
    ps: ps ?? defaultPs,
    chats: chats ?? { [KQ_ID]: kqChats, kq: kqChats, [HELPER_ID]: helperChats, 'shop-helper': helperChats },
  });
  const resolve = (env) => resolveCaller({ env, home, orca: fake.orca });
  return { s, home, kq, helper, fake, resolve };
}

const env = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });

test('the Home Chat of kq is kind home, with its chat id and kq', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(HOME_S));
  assert.deepEqual(r, { kind: 'home', chatId: HOME_S, bot: { name: 'kq', id: KQ_ID, path: w.kq.path } });
});

test('the Home Chat of a bot shown as "Shop Helper" is kind home for shop-helper (its folder name, not "Shop Helper")', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(HELPER_S));
  assert.deepEqual(r, { kind: 'home', chatId: HELPER_S, bot: { name: 'shop-helper', id: HELPER_ID, path: w.helper.path } });
});

test('another own chat of kq is kind own, with its chat id and kq', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(OWN_S));
  assert.deepEqual(r, { kind: 'own', chatId: OWN_S, bot: { name: 'kq', id: KQ_ID, path: w.kq.path } });
});

test('a worker of kq (parentPaneKey set) is kind worker', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(WORKER_S));
  assert.equal(r.kind, 'worker');
});

test('no ORCA_AGENT_SESSION_ID, or an empty one: kind none with no chat and no bot', async (t) => {
  const w = world(t);
  for (const e of [{ PATH: '/usr/bin:/bin' }, env(''), {}]) {
    const r = await w.resolve(e);
    assert.deepEqual(r, { kind: 'none', chatId: null, bot: null }, JSON.stringify(e));
  }
});

test('a chat id worktree ps does not show is kind none', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(UNKNOWN_S));
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('a chat in a workspace that is not a bot home is kind none', async (t) => {
  const w = world(t);
  const r = await w.resolve(env(PROJECT_S));
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('a chat listed under a bot home whose folder has no bot.json is kind none', async (t) => {
  const s = scratch(t, 'orca-caller-');
  const home = path.join(s.dir, 'home');
  const kq = makeBotFolder(home, 'kq', KQ_ID, { botJson: null });
  const fake = fakeOrca({
    ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]),
    chats: { [KQ_ID]: chatsOf('kq', [{ id: HOME_S, home: true }]) },
  });
  const r = await resolveCaller({ env: env(HOME_S), home, orca: fake.orca });
  assert.equal(r.kind, 'none');
  assert.equal(r.bot, null);
});

test('an orca call that fails gives kind none: ps rejects, ps answers ok false, bot chats rejects or answers ok false', async (t) => {
  const failures = [
    ['worktree ps rejects', { ps: new Error('orca: not running') }],
    ['worktree ps answers ok false', { ps: { ok: false, error: { code: 'runtime_error', message: 'no runtime' } } }],
    ['bot chats rejects', { chats: { [KQ_ID]: new Error('orca: timed out'), kq: new Error('orca: timed out') } }],
    ['bot chats answers ok false', { chats: { [KQ_ID]: { ok: false, error: { code: 'not_found' } }, kq: { ok: false, error: { code: 'not_found' } } } }],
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

test('the calls made are worktree ps and bot chats for the bot\'s id', async (t) => {
  const w = world(t);
  await w.resolve(env(OWN_S));
  const calls = w.fake.calls.map((c) => c.filter((x) => x !== '--json'));
  assert.ok(calls.some((c) => c[0] === 'worktree' && c[1] === 'ps'), JSON.stringify(calls));
  assert.ok(calls.some((c) => c[0] === 'bot' && c[1] === 'chats' && c.includes('--bot') && c[c.indexOf('--bot') + 1] === KQ_ID), JSON.stringify(calls));
});
