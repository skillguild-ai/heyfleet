// Tests of Orca's mailboxes in its panel: plugins/orca/lib/panel.js
// orcaMailboxes(rows, { orca, home }) and the `mailboxes` of panelState.
// Written from the requirement, not from the code: spec chat-views "The panel
// of an app" (the Orca part: the `home` of each Orca bot shown as its Home
// Chat, with no time; each named chat with its id, its title and when it took
// the name; scenario "Orca shows the title"); design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 42 and 43 (the title from
// `orca bot chats --bot <id> --all`, so a closed chat is found too; only the
// title is used and nothing is kept; `orca-home:<bot>` is never shown).
//
// The orca seam is the stand-in of helpers.js (fakeOrca), which records each
// call. Only kq's Orca id is a key of its chats answer, so the plugin must ask
// by the id in bot.json.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import { T0, HOUR, MINUTE } from '../../core/helpers/messages.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S, HELPER_S, UNKNOWN_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome,
} from './helpers.js';
import { setChat } from '../../../core/chats.js';

const T = { timeout: 30_000 };

async function loadPanel() {
  return import('../../../plugins/orca/lib/panel.js');
}

const DESK_S = 'c0ffee00-0000-4000-8000-000000000008'; // a named chat of shop-helper
const SET_REVIEW = T0 - 3 * HOUR;
const SET_HELPER = T0 - 2 * HOUR;

// A home with the Orca bots kq and shop-helper (folders, bot.json with their
// ids) and an Orca stand-in that lists both as bot homes. kq's chats: its
// Home Chat "Daily work", an open chat "Notes" and a closed chat "Code
// review". shop-helper's chats: its Home Chat "Shop" only.
function world(t, { kqChats, helperChats, ps } = {}) {
  const s = scratch(t, 'orca-panel-mb-');
  const home = path.join(s.dir, 'home');
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  const chats = {
    [KQ_ID]:
      kqChats ??
      chatsOf('kq', [
        { id: HOME_S, home: true, title: 'Daily work' },
        { id: OWN2_S, home: false, title: 'Notes' },
        { id: OWN_S, home: false, closed: true, title: 'Code review' },
      ]),
    [HELPER_ID]: helperChats ?? chatsOf('Shop Helper', [
        { id: HELPER_S, home: true, title: 'Shop' },
        { id: DESK_S, home: false, title: 'Desk' },
      ]),
  };
  const fake = fakeOrca({
    ps:
      ps ??
      psOf([
        botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN2_S)]),
        botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S), ownChat(DESK_S)]),
      ]),
    chats,
  });
  return { s, home, kq, helper, fake };
}

// What listMailboxes gives for such a home (the shape of core/mailboxes.js).
const ROWS = [
  { bot: 'kq', name: 'home', chat: 'orca-home:kq', since: T0 - 30 * HOUR, fallback: false },
  { bot: 'kq', name: 'notes', chat: null, since: null, fallback: false },
  { bot: 'kq', name: 'review', chat: OWN_S, since: SET_REVIEW, fallback: false },
  { bot: 'main', name: 'home', chat: null, since: null, fallback: true },
  { bot: 'qa', name: 'review', chat: null, since: null, fallback: false },
  { bot: 'shop-helper', name: 'desk', chat: DESK_S, since: SET_HELPER, fallback: false },
  { bot: 'shop-helper', name: 'home', chat: 'orca-home:shop-helper', since: T0 - 40 * HOUR, fallback: false },
];

const byPair = (list, bot, name) => list.find((m) => m.bot === bot && m.name === name);
const noHomeKey = (value, what) => assert.ok(!JSON.stringify(value).includes('orca-home:'), `${what}: no text orca-home: anywhere`);
const chatsCalls = (calls, id) => calls.map((c) => c.filter((x) => x !== '--json')).filter((c) => c[0] === 'bot' && c[1] === 'chats' && c.includes(id));

test('orcaMailboxes: kq/home is shown as kq\'s Home Chat, with its real id and title from Orca\'s list, and no time', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  assert.deepEqual(byPair(out, 'kq', 'home'), { bot: 'kq', name: 'home', chat: HOME_S, title: 'Daily work', since: null, homeChat: true, fallback: false });
  assert.deepEqual(byPair(out, 'shop-helper', 'home'), {
    bot: 'shop-helper', name: 'home', chat: HELPER_S, title: 'Shop', since: null, homeChat: true, fallback: false,
  });
  noHomeKey(out, 'the result');
});

test('orcaMailboxes: the list is asked for with --all, by the Orca id of the bot', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  const asked = fake.calls.map((c) => c.filter((x) => x !== '--json'));
  assert.ok(
    asked.some((c) => JSON.stringify(c) === JSON.stringify(['bot', 'chats', '--bot', KQ_ID, '--all'])),
    `orca bot chats --bot <kq id> --all was asked; calls: ${JSON.stringify(asked)}`,
  );
  for (const c of asked.filter((x) => x[0] === 'bot' && x[1] === 'chats')) assert.ok(c.includes('--all'), `every chats list is asked with --all: ${JSON.stringify(c)}`);
});

test('orcaMailboxes: a named chat of kq has its Orca chat id, its title from the same list (a closed chat too) and its set_at', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  assert.deepEqual(byPair(out, 'kq', 'review'), { bot: 'kq', name: 'review', chat: OWN_S, title: 'Code review', since: SET_REVIEW, homeChat: false, fallback: false });
  assert.deepEqual(byPair(out, 'shop-helper', 'desk'), {
    bot: 'shop-helper', name: 'desk', chat: DESK_S, title: 'Desk', since: SET_HELPER, homeChat: false, fallback: false,
  });
});

test('orcaMailboxes: a row held by no chat has title null and homeChat false, the rest unchanged', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  assert.deepEqual(byPair(out, 'kq', 'notes'), { bot: 'kq', name: 'notes', chat: null, title: null, since: null, homeChat: false, fallback: false });
  assert.deepEqual(byPair(out, 'main', 'home'), { bot: 'main', name: 'home', chat: null, title: null, since: null, homeChat: false, fallback: true });
  assert.deepEqual(byPair(out, 'qa', 'review'), { bot: 'qa', name: 'review', chat: null, title: null, since: null, homeChat: false, fallback: false });
});

test('orcaMailboxes: every row is kept, each pair once', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  const keys = out.map((m) => `${m.bot}/${m.name}`).sort();
  assert.deepEqual(keys, ROWS.map((m) => `${m.bot}/${m.name}`).sort());
});

test('orcaMailboxes: a row of a chat id that is not in the bot\'s list has title null and keeps its chat and since', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = [{ bot: 'kq', name: 'lost', chat: UNKNOWN_S, since: SET_REVIEW, fallback: false }];
  const out = await orcaMailboxes(rows, { orca: fake.orca, home });
  assert.deepEqual(out, [{ bot: 'kq', name: 'lost', chat: UNKNOWN_S, title: null, since: SET_REVIEW, homeChat: false, fallback: false }]);
});

test('orcaMailboxes: a held row of a bot that Orca does not know has title null and homeChat false', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = [{ bot: 'ghost', name: 'desk', chat: 'chat-of-ghost', since: SET_REVIEW, fallback: false }];
  const out = await orcaMailboxes(rows, { orca: fake.orca, home });
  assert.deepEqual(out, [{ bot: 'ghost', name: 'desk', chat: 'chat-of-ghost', title: null, since: SET_REVIEW, homeChat: false, fallback: false }]);
});

test('orcaMailboxes: the home key of a bot that Orca does not know is never shown', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = [{ bot: 'ghost', name: 'home', chat: 'orca-home:ghost', since: SET_REVIEW, fallback: false }];
  const out = await orcaMailboxes(rows, { orca: fake.orca, home });
  assert.equal(out.length, 1);
  assert.equal(out[0].chat, null);
  assert.equal(out[0].since, null);
  noHomeKey(out, 'the result');
});

for (const [what, kqChats] of [
  ['rejects', new Error('orca is not running')],
  ['refuses', { ok: false, error: { code: 'not_found', message: 'no such bot' } }],
  ['has no Home Chat', chatsOf('kq', [{ id: OWN_S, home: false, title: 'Code review' }])],
  ['gives no chats', { ok: true, result: { bot: 'kq', chats: [] } }],
]) {
  test(`orcaMailboxes: when Orca's list of kq ${what}, kq/home has chat null, title null, homeChat true, and no orca-home:`, T, async (t) => {
    const { orcaMailboxes } = await loadPanel();
    const { home, fake } = world(t, { kqChats });
    const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
    assert.deepEqual(byPair(out, 'kq', 'home'), { bot: 'kq', name: 'home', chat: null, title: null, since: null, homeChat: true, fallback: false });
    noHomeKey(out, 'the result');
    // shop-helper is not touched by kq's failure
    assert.deepEqual(byPair(out, 'shop-helper', 'home'), {
      bot: 'shop-helper', name: 'home', chat: HELPER_S, title: 'Shop', since: null, homeChat: true, fallback: false,
    });
  });
}

test('orcaMailboxes: when Orca\'s list of kq cannot be read, a named chat of kq keeps its chat id and since, with title null', T, async (t) => {
  const { home, fake } = world(t, { kqChats: new Error('orca is not running') });
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  assert.deepEqual(byPair(out, 'kq', 'review'), { bot: 'kq', name: 'review', chat: OWN_S, title: null, since: SET_REVIEW, homeChat: false, fallback: false });
});

test('orcaMailboxes: when `orca worktree ps` fails, every home row has chat null and homeChat true, and no orca-home:', T, async (t) => {
  const { home, fake } = world(t, { ps: new Error('orca is not running') });
  const { orcaMailboxes } = await loadPanel();
  const out = await orcaMailboxes(structuredClone(ROWS), { orca: fake.orca, home });
  assert.deepEqual(byPair(out, 'kq', 'home'), { bot: 'kq', name: 'home', chat: null, title: null, since: null, homeChat: true, fallback: false });
  assert.deepEqual(byPair(out, 'shop-helper', 'home'), { bot: 'shop-helper', name: 'home', chat: null, title: null, since: null, homeChat: true, fallback: false });
  noHomeKey(out, 'the result');
});

test('orcaMailboxes: each bot\'s list is asked for once, however many rows the bot has', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = [
    ...structuredClone(ROWS),
    { bot: 'kq', name: 'notes2', chat: OWN2_S, since: SET_REVIEW, fallback: false },
  ];
  await orcaMailboxes(rows, { orca: fake.orca, home });
  assert.equal(chatsCalls(fake.calls, KQ_ID).length, 1, 'kq\'s list once');
  assert.equal(chatsCalls(fake.calls, HELPER_ID).length, 1, 'shop-helper\'s list once');
});

test('orcaMailboxes: rows with no Orca bot ask Orca for no chats list', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = [
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true },
    { bot: 'qa', name: 'review', chat: null, since: null, fallback: false },
  ];
  const out = await orcaMailboxes(rows, { orca: fake.orca, home });
  assert.deepEqual(out, rows.map((r) => ({ ...r, title: null, homeChat: false })));
  assert.equal(fake.calls.filter((c) => c[0] === 'bot' && c[1] === 'chats').length, 0);
});

test('orcaMailboxes: a title is used, not kept: a new title in Orca\'s list shows at the next call', T, async (t) => {
  let title = 'Daily work';
  const { home, fake } = world(t, { kqChats: () => chatsOf('kq', [{ id: HOME_S, home: true, title }]) });
  const { orcaMailboxes } = await loadPanel();
  const first = await orcaMailboxes([{ bot: 'kq', name: 'home', chat: 'orca-home:kq', since: T0, fallback: false }], { orca: fake.orca, home });
  assert.equal(first[0].title, 'Daily work');
  title = 'Weekly work';
  const second = await orcaMailboxes([{ bot: 'kq', name: 'home', chat: 'orca-home:kq', since: T0, fallback: false }], { orca: fake.orca, home });
  assert.equal(second[0].title, 'Weekly work');
});

// ------------------------------------------------------------ panelState's mailboxes

// A home set up for Orca (identity A), with kq's home held under its key, a
// named chat of kq (review) and a notice for qa/review that no chat holds.
async function setUpWorld(t) {
  const w = world(t);
  const base = T0;
  const ctx = orcaStore(w.s, w.home, { base, identity: true });
  holdHome(ctx.store, 'kq');
  assert.equal(setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: SET_REVIEW }).status, 'set');
  await ctx.seed([{ n: 1, toBot: 'qa', toChat: 'review' }], { now: base + 2 * MINUTE });
  ctx.lease.release();
  return { ...w, ctx, clock: () => base + 10 * MINUTE };
}

// The press is on by default in Orca after the second round of live checks
// (2026-12-26): the rows held by a known chat have press true, the others
// false.
test('panelState: the mailboxes are Orca\'s, each with sinceText; kq/home as its Home Chat, never orca-home:', T, async (t) => {
  const { home, fake, clock } = await setUpWorld(t);
  const { panelState } = await loadPanel();
  const state = await panelState({ home, orca: fake.orca, clock });
  assert.equal(state.setup, true);
  const { mailboxes } = state;
  assert.deepEqual(byPair(mailboxes, 'kq', 'home'), {
    bot: 'kq', name: 'home', chat: HOME_S, title: 'Daily work', since: null, sinceText: null, homeChat: true, fallback: false, press: true,
  });
  const review = byPair(mailboxes, 'kq', 'review');
  assert.deepEqual({ ...review, sinceText: undefined }, {
    bot: 'kq', name: 'review', chat: OWN_S, title: 'Code review', since: SET_REVIEW, sinceText: undefined, homeChat: false, fallback: false, press: true,
  });
  assert.equal(typeof review.sinceText, 'string');
  // SET_REVIEW is 05:00 UTC (T0 is 08:00 UTC); TZ is UTC in this file.
  assert.match(review.sinceText, /05:00/);
  assert.deepEqual(byPair(mailboxes, 'qa', 'review'), {
    bot: 'qa', name: 'review', chat: null, title: null, since: null, sinceText: null, homeChat: false, fallback: false, press: false,
  });
  assert.deepEqual(byPair(mailboxes, 'main', 'home'), {
    bot: 'main', name: 'home', chat: null, title: null, since: null, sinceText: null, homeChat: false, fallback: true, press: false,
  });
  noHomeKey(state, 'the state');
});

test('panelState: Orca\'s titles are not kept in the store or the home', T, async (t) => {
  const { home, fake, clock, ctx } = await setUpWorld(t);
  const { panelState } = await loadPanel();
  await panelState({ home, orca: fake.orca, clock });
  const dump = JSON.stringify(
    ctx.store.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all()
      .map((r) => ctx.store.db.prepare(`SELECT * FROM "${r.name}"`).all()),
  );
  for (const title of ['Daily work', 'Code review', 'Notes', 'Shop', 'Desk']) assert.ok(!dump.includes(title), `the title ${title} is not in the store`);
});

test('orcaMailboxes: fallback is passed on unchanged, also on a home row of an Orca bot', T, async (t) => {
  const { home, fake } = world(t);
  const { orcaMailboxes } = await loadPanel();
  const rows = structuredClone(ROWS).map((r) => ({ ...r, fallback: r.bot === 'kq' && r.name === 'home' }));
  const out = await orcaMailboxes(rows, { orca: fake.orca, home });
  for (const r of rows) assert.equal(byPair(out, r.bot, r.name).fallback, r.fallback, `${r.bot}/${r.name}`);
  assert.deepEqual(byPair(out, 'kq', 'home'), { bot: 'kq', name: 'home', chat: HOME_S, title: 'Daily work', since: null, homeChat: true, fallback: true });
});
