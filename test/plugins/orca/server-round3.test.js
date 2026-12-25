// Tests for the Orca bots' tool server, names and
// the fallback: plugins/orca/bin/server.js startOrcaToolServer.
// Requirement:
//   the tools read the fallback from
//   ~/.heyfleet/orca/config.json at each call (fallback, else
//   main); inbox reads the notices routed to the fallback's home when
//   this chat holds it. whoami takes { name, bot, chat }, bot an alias of
//   name: both given and different -> refused, sets nothing, isError
//   ("not set: conflicting name arguments; give only name"); name kq alone,
//   bot kq alone or both kq -> as before with bot kq. The rules of identity
//   in Orca stay. Words: the fixed parts of the server's own answers say name, not
//   bot; "Orca bot" is allowed for Orca's own bots.
// Spec: docs/design.md "Names, the fallback and the first question".
//
// The home has identity A, B a friend, notices stored through receiveBatch
// (helpers orcaStore); home rows written with core setChat (helpers
// holdHome); the orca CLI is a stand-in (helpers fakeOrca). Orca bot names,
// addresses and chat names here contain no "bot" unless a test says so.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { chatIdentity } from '../../../core/chats.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  KQ_ID, OPS_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, messageState, within, orcaDir,
} from './helpers.js';

const ADDRESS = 'owner/mac-a/orca';
const TRIAGE_ID = '0b5e8c1a-5555-4aaa-8bbb-00000000000e';
const MAIN_ID = '0b5e8c1a-6666-4aaa-8bbb-00000000000f';
const OPS_S = 'c0ffee00-0000-4000-8000-000000000012'; // ops's Home Chat
const TRIAGE_S = 'c0ffee00-0000-4000-8000-000000000011'; // triage's Home Chat
const MAIN_S = 'c0ffee00-0000-4000-8000-000000000013'; // main's Home Chat
const HELPER_S = 'c0ffee00-0000-4000-8000-000000000014'; // shop-helper's Home Chat

const ORCA_BOTS = {
  kq: { id: KQ_ID, home: HOME_S, own: [OWN_S, OWN2_S] },
  ops: { id: OPS_ID, home: OPS_S, own: [] },
  triage: { id: TRIAGE_ID, home: TRIAGE_S, own: [] },
  main: { id: MAIN_ID, home: MAIN_S, own: [] },
  'shop-helper': { id: HELPER_ID, home: HELPER_S, own: [] },
};

// A home set up for orca with the given Orca bots (names of ORCA_BOTS), each
// with its Home Chat and home row; config.json changed by `config`
// (an object merged in; a key set to undefined is removed).
async function world(t, { bots, config = {}, seed = [] }) {
  const s = scratch(t, 'orca-srv3-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const file = path.join(orcaDir(home), 'config.json');
  const merged = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...config };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n');
  const worktrees = [];
  const chats = {};
  for (const name of bots) {
    const b = ORCA_BOTS[name];
    const folder = makeBotFolder(home, name, b.id);
    holdHome(ctx.store, name);
    worktrees.push(botHome(folder.path, name, [ownChat(b.home), ...b.own.map(ownChat)]));
    const list = chatsOf(name, [{ id: b.home, home: true }, ...b.own.map((id) => ({ id, home: false }))]);
    chats[b.id] = list;
    chats[name] = list;
  }
  const made = seed.length ? await ctx.seed(seed, { now: base + 1000 }) : [];
  ctx.lease.release();
  const fake = fakeOrca({ ps: psOf(worktrees), chats });
  const serve = async (id) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 15_000 });
    const server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id }, orca: fake.orca, input, output, submitTimeoutMs: 300 });
    t.after(async () => {
      client.end();
      await within(server.closed, 5000, 'the tool server to close');
    });
    await client.initialize();
    return client;
  };
  const setConfig = (change) => {
    const now = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...change };
    for (const [k, v] of Object.entries(now)) if (v === undefined) delete now[k];
    fs.writeFileSync(file, JSON.stringify(now, null, 2) + '\n');
  };
  return { s, home, store: ctx.store, made, serve, setConfig };
}

const textOf = (result) => result.content.map((c) => c.text).join('');

// ------------------------------------------------------------ the fallback key, through inbox

test('config.json with fallback triage: the notice for a name nobody holds is read from triage\'s Home Chat, not from ops\'s', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'triage', 'ops'], config: { fallback: 'triage' }, seed: [{ n: 1, toBot: 'kx', body: 'for nobody yet' }] });
  const ops = await w.serve(OPS_S);
  const triage = await w.serve(TRIAGE_S);
  const opsRead = await ops.text('inbox', {});
  assert.ok(!opsRead.includes('for nobody yet'), `ops's Home Chat does not show it: ${opsRead}`);
  assert.equal(messageState(w.store, w.made[0].id), 'unread', 'ops read nothing');
  const triageRead = await triage.text('inbox', {});
  assert.ok(triageRead.includes('for nobody yet'), triageRead);
  assert.ok(triageRead.includes('for kx'), `names the original addressee: ${triageRead}`);
});

test('the fallback is read from config.json at each call: changed from triage to ops while the server runs, the next inbox of ops\'s Home Chat gets the notice', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'triage', 'ops'], config: { fallback: 'triage' }, seed: [{ n: 1, toBot: 'kx', body: 'moved to ops' }] });
  const ops = await w.serve(OPS_S);
  assert.ok(!(await ops.text('inbox', {})).includes('moved to ops'), 'set-up: with fallback triage, ops does not get it');
  w.setConfig({ fallback: 'ops' });
  const read = await ops.text('inbox', {});
  assert.ok(read.includes('moved to ops'), read);
});

// ------------------------------------------------------------ no value: main

test('config.json with no fallback: the notice for a name nobody holds is read from main\'s Home Chat, not from shop-helper\'s', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'main', 'shop-helper'], config: { fallback: undefined }, seed: [{ n: 1, toBot: 'kx', body: 'for the fallback main' }] });
  const helper = await w.serve(HELPER_S);
  assert.ok(!(await helper.text('inbox', {})).includes('for the fallback main'), 'shop-helper is no fallback by default');
  const main = await w.serve(MAIN_S);
  const read = await main.text('inbox', {});
  assert.ok(read.includes('for the fallback main'), read);
  assert.ok(read.includes('for kx'), read);
});

test('no fallback value and no Orca bot main: the notice stays unread', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'shop-helper'], seed: [{ n: 1, toBot: 'kx', body: 'nobody gets this' }] });
  const helper = await w.serve(HELPER_S);
  const kq = await w.serve(HOME_S);
  assert.ok(!(await helper.text('inbox', {})).includes('nobody gets this'));
  assert.ok(!(await kq.text('inbox', {})).includes('nobody gets this'));
  assert.equal(messageState(w.store, w.made[0].id), 'unread');
});

// ------------------------------------------------------------ whoami name

test('whoami with name in the Home Chat: name kq alone and name kq with bot kq are taken as bot kq was; name kq with bot qa is refused', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'ops'] });
  const home = await w.serve(HOME_S);
  for (const args of [{ name: 'kq' }, { name: 'kq', bot: 'kq' }, { bot: 'kq' }]) {
    const r = await home.call('whoami', args);
    assert.notEqual(r.isError, true, `${JSON.stringify(args)}: ${textOf(r)}`);
    assert.ok(textOf(r).includes(`${ADDRESS}/kq/home`), `${JSON.stringify(args)}: ${textOf(r)}`);
  }
  const conflict = await home.call('whoami', { name: 'kq', bot: 'qa' });
  assert.equal(conflict.isError, true, textOf(conflict));
  assert.match(textOf(conflict), /conflicting name/);
  assert.equal(chatIdentity(w.store, HOME_S), null, 'no row under the Home Chat\'s id');
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kq'), { bot: 'kq', name: 'home' });
  const other = await home.call('whoami', { name: 'ops' });
  assert.equal(other.isError, true, `another Orca bot's name is refused: ${textOf(other)}`);
});

test('whoami with name in another own chat: name kq with chat review sets kq/review; name and bot different is refused and sets nothing; the same is taken', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'ops'] });
  const first = await w.serve(OWN_S);
  const second = await w.serve(OWN2_S);

  const refused = await second.call('whoami', { name: 'kq', bot: 'qa', chat: 'review' });
  assert.equal(refused.isError, true, textOf(refused));
  assert.match(textOf(refused), /conflicting name/);
  assert.equal(chatIdentity(w.store, OWN2_S), null, 'sets nothing');

  const set = await first.call('whoami', { name: 'kq', chat: 'review' });
  assert.notEqual(set.isError, true, textOf(set));
  assert.ok(textOf(set).includes(`${ADDRESS}/kq/review`), textOf(set));
  assert.deepEqual(chatIdentity(w.store, OWN_S), { bot: 'kq', name: 'review' });

  const same = await second.call('whoami', { name: 'kq', bot: 'kq', chat: 'triage-notes' });
  assert.notEqual(same.isError, true, textOf(same));
  assert.deepEqual(chatIdentity(w.store, OWN2_S), { bot: 'kq', name: 'triage-notes' });

  const home = await first.call('whoami', { name: 'kq', chat: 'home' });
  assert.equal(home.isError, true, `home stays with the Home Chat: ${textOf(home)}`);
});

// ------------------------------------------------------------ words

// The fixed words of a text say "bot" only as "Orca bot".
function assertWords(text, what) {
  const rest = text.replace(/Orca bots?/g, '');
  assert.ok(!/bot/i.test(rest), `${what}: "bot" only as "Orca bot": ${text}`);
}

test('the Orca server\'s whoami refusals say name, never bot (but as Orca bot)', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kq', 'ops'], config: { fallback: 'ops' } });
  const home = await w.serve(HOME_S);
  const own = await w.serve(OWN_S);
  const cases = [
    ['another name in the Home Chat', home, { name: 'ops' }],
    ['home in a second chat', own, { name: 'kq', chat: 'home' }],
    ['no chat name in a second chat', own, { name: 'kq' }],
    ['a second set in the Home Chat', home, { name: 'kq', chat: 'review' }],
  ];
  for (const [what, client, args] of cases) {
    const r = await client.call('whoami', args);
    assert.equal(r.isError, true, `${what}: refused: ${textOf(r)}`);
    assertWords(textOf(r), what);
  }
});
