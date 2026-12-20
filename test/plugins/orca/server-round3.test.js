// Round 3 tests for the Orca bots' tool server (group 29 in PR 53: names and
// the fallback): plugins/orca/bin/server.js startOrcaToolServer.
// Requirement: work/issue-17-orca-plugin/interface-round3.md
//   section 2 "Tool server": the tools read the fallback from
//   ~/.agent-msg/orca/config.json at each call (fallback, else botFather,
//   else main); inbox reads the notices routed to the fallback's home when
//   this chat holds it. whoami takes { name, bot, chat }, bot an alias of
//   name: both given and different -> refused, sets nothing, isError
//   ("not set: conflicting name arguments; give only name"); name kb alone,
//   bot kb alone or both kb -> as before with bot kb. The Orca rules (D3)
//   stay. Words: the fixed parts of the server's own answers say name, not
//   bot, and never "Bot Father"; "Orca bot" is allowed for Orca's own bots.
//   Section 3, new tests 2 (old and new keys, through inbox), 3 (no value:
//   main), 4 (whoami name) and 5 (words).
// Spec: design.md "Names, the fallback and the first question (task 29)";
//   tasks.md 29.1, 29.2, 29.3.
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
  KB_ID, OPS_ID, BF_ID, HOME_S, OWN_S, OWN2_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, messageState, within, orcaDir,
} from './helpers.js';

const ADDRESS = 'owner/mac-a/orca';
const TRIAGE_ID = '0b5e8c1a-5555-4aaa-8bbb-00000000000e';
const MAIN_ID = '0b5e8c1a-6666-4aaa-8bbb-00000000000f';
const OPS_S = 'c0ffee00-0000-4000-8000-000000000012'; // ops's Home Chat
const TRIAGE_S = 'c0ffee00-0000-4000-8000-000000000011'; // triage's Home Chat
const MAIN_S = 'c0ffee00-0000-4000-8000-000000000013'; // main's Home Chat
const BF_S = 'c0ffee00-0000-4000-8000-000000000014'; // bot-father's Home Chat

const ORCA_BOTS = {
  kb: { id: KB_ID, home: HOME_S, own: [OWN_S, OWN2_S] },
  ops: { id: OPS_ID, home: OPS_S, own: [] },
  triage: { id: TRIAGE_ID, home: TRIAGE_S, own: [] },
  main: { id: MAIN_ID, home: MAIN_S, own: [] },
  'bot-father': { id: BF_ID, home: BF_S, own: [] },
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

// ------------------------------------------------------------ 2. old and new keys, through inbox

test('round 3 #2 config.json with fallback triage and botFather ops: the notice for a name nobody holds is read from triage\'s Home Chat, not from ops\'s', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'triage', 'ops'], config: { fallback: 'triage', botFather: 'ops' }, seed: [{ n: 1, toBot: 'kx', body: 'for nobody yet' }] });
  const ops = await w.serve(OPS_S);
  const triage = await w.serve(TRIAGE_S);
  const opsRead = await ops.text('inbox', {});
  assert.ok(!opsRead.includes('for nobody yet'), `ops's Home Chat does not show it: ${opsRead}`);
  assert.equal(messageState(w.store, w.made[0].id), 'unread', 'ops read nothing');
  const triageRead = await triage.text('inbox', {});
  assert.ok(triageRead.includes('for nobody yet'), triageRead);
  assert.ok(triageRead.includes('for kx'), `names the original addressee: ${triageRead}`);
});

test('round 3 #2 the fallback is read from config.json at each call: changed from triage to ops while the server runs, the next inbox of ops\'s Home Chat gets the notice', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'triage', 'ops'], config: { fallback: 'triage' }, seed: [{ n: 1, toBot: 'kx', body: 'moved to ops' }] });
  const ops = await w.serve(OPS_S);
  assert.ok(!(await ops.text('inbox', {})).includes('moved to ops'), 'set-up: with fallback triage, ops does not get it');
  w.setConfig({ fallback: 'ops' });
  const read = await ops.text('inbox', {});
  assert.ok(read.includes('moved to ops'), read);
});

// ------------------------------------------------------------ 3. no value: main

test('round 3 #3 config.json with neither fallback nor botFather: the notice for a name nobody holds is read from main\'s Home Chat, not from bot-father\'s', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'main', 'bot-father'], config: { fallback: undefined, botFather: undefined }, seed: [{ n: 1, toBot: 'kx', body: 'for the fallback main' }] });
  const bf = await w.serve(BF_S);
  assert.ok(!(await bf.text('inbox', {})).includes('for the fallback main'), 'bot-father is no fallback by default');
  const main = await w.serve(MAIN_S);
  const read = await main.text('inbox', {});
  assert.ok(read.includes('for the fallback main'), read);
  assert.ok(read.includes('for kx'), read);
});

test('round 3 #3 no fallback value and no Orca bot main: the notice stays unread', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'bot-father'], seed: [{ n: 1, toBot: 'kx', body: 'nobody gets this' }] });
  const bf = await w.serve(BF_S);
  const kb = await w.serve(HOME_S);
  assert.ok(!(await bf.text('inbox', {})).includes('nobody gets this'));
  assert.ok(!(await kb.text('inbox', {})).includes('nobody gets this'));
  assert.equal(messageState(w.store, w.made[0].id), 'unread');
});

// ------------------------------------------------------------ 4. whoami name

test('round 3 #4 whoami with name in the Home Chat: name kb alone and name kb with bot kb are taken as bot kb was; name kb with bot qa is refused', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'ops'] });
  const home = await w.serve(HOME_S);
  for (const args of [{ name: 'kb' }, { name: 'kb', bot: 'kb' }, { bot: 'kb' }]) {
    const r = await home.call('whoami', args);
    assert.notEqual(r.isError, true, `${JSON.stringify(args)}: ${textOf(r)}`);
    assert.ok(textOf(r).includes(`${ADDRESS}/kb/home`), `${JSON.stringify(args)}: ${textOf(r)}`);
  }
  const conflict = await home.call('whoami', { name: 'kb', bot: 'qa' });
  assert.equal(conflict.isError, true, textOf(conflict));
  assert.match(textOf(conflict), /conflicting name/);
  assert.equal(chatIdentity(w.store, HOME_S), null, 'no row under the Home Chat\'s id');
  assert.deepEqual(chatIdentity(w.store, 'orca-home:kb'), { bot: 'kb', name: 'home' });
  const other = await home.call('whoami', { name: 'ops' });
  assert.equal(other.isError, true, `another Orca bot's name is refused (D3): ${textOf(other)}`);
});

test('round 3 #4 whoami with name in another own chat: name kb with chat review sets kb/review; name and bot different is refused and sets nothing; the same is taken', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'ops'] });
  const first = await w.serve(OWN_S);
  const second = await w.serve(OWN2_S);

  const refused = await second.call('whoami', { name: 'kb', bot: 'qa', chat: 'review' });
  assert.equal(refused.isError, true, textOf(refused));
  assert.match(textOf(refused), /conflicting name/);
  assert.equal(chatIdentity(w.store, OWN2_S), null, 'sets nothing');

  const set = await first.call('whoami', { name: 'kb', chat: 'review' });
  assert.notEqual(set.isError, true, textOf(set));
  assert.ok(textOf(set).includes(`${ADDRESS}/kb/review`), textOf(set));
  assert.deepEqual(chatIdentity(w.store, OWN_S), { bot: 'kb', name: 'review' });

  const same = await second.call('whoami', { name: 'kb', bot: 'kb', chat: 'triage-notes' });
  assert.notEqual(same.isError, true, textOf(same));
  assert.deepEqual(chatIdentity(w.store, OWN2_S), { bot: 'kb', name: 'triage-notes' });

  const home = await first.call('whoami', { name: 'kb', chat: 'home' });
  assert.equal(home.isError, true, `home stays with the Home Chat (D3): ${textOf(home)}`);
});

// ------------------------------------------------------------ 5. words

// The fixed words of a text say "bot" only as "Orca bot", and never "Bot Father".
function assertWords(text, what) {
  assert.ok(!/bot father/i.test(text), `${what}: no "Bot Father": ${text}`);
  const rest = text.replace(/Orca bots?/g, '');
  assert.ok(!/bot/i.test(rest), `${what}: "bot" only as "Orca bot": ${text}`);
}

test('round 3 #5 the Orca server\'s whoami refusals say name, never bot (but as Orca bot) or Bot Father', { timeout: 30_000 }, async (t) => {
  const w = await world(t, { bots: ['kb', 'ops'], config: { fallback: 'ops' } });
  const home = await w.serve(HOME_S);
  const own = await w.serve(OWN_S);
  const cases = [
    ['another name in the Home Chat', home, { name: 'ops' }],
    ['home in a second chat', own, { name: 'kb', chat: 'home' }],
    ['no chat name in a second chat', own, { name: 'kb' }],
    ['a second set in the Home Chat', home, { name: 'kb', chat: 'review' }],
  ];
  for (const [what, client, args] of cases) {
    const r = await client.call('whoami', args);
    assert.equal(r.isError, true, `${what}: refused: ${textOf(r)}`);
    assertWords(textOf(r), what);
  }
});
