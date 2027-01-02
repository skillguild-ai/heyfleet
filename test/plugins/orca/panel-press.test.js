// Tests of the press on a mailbox row in Orca's panel:
// plugins/orca/lib/panel.js panelState({ home, orca, clock, pressOn }) (each
// mailbox row gets `press`) and panelChange({ action: 'open', mailbox }, { home,
// orca, clock, pressOn }), plugins/orca/bin/panel.js answerRequest with the
// default switch, and the switch PANEL_PRESS_ON in core/panel.js.
// Written from the requirement and the public interface, not from the code
// (2026-12-26): spec chat-views "The panel of an app" (the main action of a
// held row is a press that opens that chat in the app, by the app's own means;
// a press on a row that no chat holds does nothing; the press is switched on
// for an app only after the live checks have seen it open the right chat;
// scenario "Orca shows the title": a press, once switched on, opens that Home
// Chat); design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 40, 43 and 44 and "Live checks, first round (2026-12-26)" (Orca's
// means: `orca bot chats open <chat id> --bot <bot id> --focus`; the home of an
// Orca bot is held under orca-home:<bot>, which is never given to Orca; the
// chat is looked up when the press arrives). The switch is on by default in
// Orca after the second round of live checks (2026-12-26), which saw a press
// open the chat of another bot, and back.
//
// The orca seam is a stand-in: helpers.js fakeOrca for `worktree ps` and
// `bot chats --bot <id> --all`, wrapped so that `bot chats open` is recorded
// and answered here. The real `orca bot chats open` is never run.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setChat } from '../../../core/chats.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, HOUR, MINUTE } from '../../core/helpers/messages.js';
import {
  KQ_ID, HELPER_ID, HOME_S, OWN_S, OWN2_S, HELPER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome,
} from './helpers.js';

const T = { timeout: 30_000 };
const CLOCK = () => T0 + 10 * MINUTE;
const DESK_S = 'c0ffee00-0000-4000-8000-00000000000a'; // a named chat of shop-helper
const NEW_HOME_S = 'c0ffee00-0000-4000-8000-00000000000b'; // a new Home Chat of kq
const SET_REVIEW = T0 - 3 * HOUR;
const SET_DESK = T0 - 2 * HOUR;
const NOT_OPENED = /^Nothing was opened: /;

const loadPanel = () => import('../../../plugins/orca/lib/panel.js');
const loadBin = () => import('../../../plugins/orca/bin/panel.js');
const loadCorePanel = () => import('../../../core/panel.js');

const strip = (args) => args.filter((x) => x !== '--json');
const isOpen = (args) => {
  const a = strip(args);
  return a[0] === 'bot' && a[1] === 'chats' && a[2] === 'open';
};
const openArgs = (chat, botId) => ['bot', 'chats', 'open', chat, '--bot', botId, '--focus'];

// The orca seam: `bot chats open` is answered by `open` (a value, an Error to
// throw, or a function of the args) and recorded in `opens`, without --json;
// every other call goes to fakeOrca. `calls` holds every call.
function pressSeam({ ps, chats, open = { ok: true, result: { opened: true } } } = {}) {
  const fake = fakeOrca({ ps, chats });
  const calls = [];
  const opens = [];
  const orca = async (args) => {
    calls.push([...args]);
    if (isOpen(args)) {
      opens.push(strip(args));
      const v = typeof open === 'function' ? await open(strip(args)) : open;
      if (v instanceof Error) throw v;
      return structuredClone(v);
    }
    return fake.orca(args);
  };
  return { orca, calls, opens };
}

const rows = (store, sql) => store.db.prepare(sql).all().map((r) => ({ ...r }));
function snapshot(store) {
  const out = {};
  for (const { name } of store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()) {
    out[name] = rows(store, `SELECT * FROM "${name}"`);
  }
  return out;
}

const byPair = (list, bot, name) => list.find((m) => m.bot === bot && m.name === name);
const noHomeKey = (calls) => {
  for (const c of calls) assert.ok(!c.some((x) => String(x).includes('orca-home:')), `orca-home: is never given to Orca: ${JSON.stringify(c)}`);
};

// A home set up for Orca (identity A, friends B and C) with the Orca bots kq
// and shop-helper. kq holds its home under orca-home:kq (its Home Chat
// "Daily work" in Orca's list) and kq/review by its Orca chat OWN_S;
// shop-helper holds its home (Home Chat HELPER_S) and shop-helper/desk by
// DESK_S. A notice waits for qa/review, which no chat holds; the fallback
// main/home is held by no chat.
async function world(t, { ps, kqChats, helperChats, open, kqBotJson, extraChats = {}, prefix = 'orca-press-' } = {}) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: T0, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID, kqBotJson === undefined ? {} : { botJson: kqBotJson });
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'shop-helper');
  assert.equal(setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: SET_REVIEW }).status, 'set');
  assert.equal(setChat(ctx.store, { chat: DESK_S, bot: 'shop-helper', name: 'desk', now: SET_DESK }).status, 'set');
  await ctx.seed([{ n: 1, toBot: 'qa', toChat: 'review' }], { now: T0 + 2 * MINUTE });
  ctx.lease.release();
  const seam = pressSeam({
    ps:
      ps ??
      psOf([
        botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S)]),
        botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S), ownChat(DESK_S)]),
      ]),
    chats: {
      [KQ_ID]:
        kqChats ??
        chatsOf('kq', [
          { id: HOME_S, home: true, title: 'Daily work' },
          { id: OWN_S, home: false, title: 'Code review' },
          { id: OWN2_S, home: false, title: 'Notes' },
        ]),
      [HELPER_ID]: helperChats ?? chatsOf('Shop Helper', [
        { id: HELPER_S, home: true, title: 'Shop' },
        { id: DESK_S, home: false, title: 'Desk' },
      ]),
      ...extraChats,
    },
    open,
  });
  const opts = { home, orca: seam.orca, clock: CLOCK };
  return { s, home, store: ctx.store, seam, opts, on: { ...opts, pressOn: true }, off: { ...opts, pressOn: false } };
}

// ------------------------------------------------------------ the switch

// After the second round of live checks (2026-12-26), the press is on in Orca
// (it opened the chat of another bot, and back) and in GitHub Copilot (the
// link opened the chat that holds the name), as in Codex; Claude Code stays
// off, as its live check (2026-12-26) found the mailbox rows drawn as plain
// text and a press did nothing, and Antigravity has no press.
test('core/panel.js: the press is on in Orca, in GitHub Copilot and in Codex, off in Claude Code, and Antigravity has none', async () => {
  const { PANEL_PRESS_ON } = await loadCorePanel();
  assert.equal(PANEL_PRESS_ON.orca, true, 'Orca: on after the second round of live checks (2026-12-26)');
  assert.equal(PANEL_PRESS_ON.copilot, true, 'GitHub Copilot: on after the second round of live checks (2026-12-26)');
  assert.equal(PANEL_PRESS_ON.codex, true, 'Codex: stays on');
  assert.equal(PANEL_PRESS_ON['claude-code'], false, 'Claude Code: stays off, as its live check found the rows drawn as plain text (2026-12-26)');
  assert.notEqual(PANEL_PRESS_ON.antigravity, true, 'Antigravity: no press');
});

// ------------------------------------------------------------ panelState: press on each row

test('panelState: by default (pressOn omitted, the switch on since 2026-12-26), the rows held by a known chat have press true; rows that no chat holds have press false', T, async (t) => {
  const { opts, on } = await world(t);
  const { panelState } = await loadPanel();
  const state = await panelState(opts);
  assert.equal(state.setup, true);
  assert.ok(state.mailboxes.length >= 5, JSON.stringify(state.mailboxes));
  const pressOf = (bot, name) => byPair(state.mailboxes, bot, name)?.press;
  assert.equal(pressOf('kq', 'home'), true, 'kq/home, held by its Home Chat, found in Orca\'s list');
  assert.equal(pressOf('kq', 'review'), true, 'kq/review, a named chat');
  assert.equal(pressOf('shop-helper', 'home'), true, 'shop-helper/home');
  assert.equal(pressOf('shop-helper', 'desk'), true, 'shop-helper/desk, a named chat');
  assert.equal(pressOf('main', 'home'), false, 'the fallback, held by no chat');
  assert.equal(pressOf('qa', 'review'), false, 'qa/review, a notice waits, held by no chat');
  assert.deepEqual(state, await panelState(on), 'the default is the same as pressOn true');
});

test('panelState: with pressOn false every row has press false', T, async (t) => {
  const { off } = await world(t);
  const { panelState } = await loadPanel();
  const state = await panelState(off);
  assert.equal(state.setup, true);
  assert.ok(state.mailboxes.length >= 5, JSON.stringify(state.mailboxes));
  for (const row of state.mailboxes) assert.equal(row.press, false, `${row.bot}/${row.name}: press false`);
});

test('panelState: with pressOn true, the rows held by a known chat have press true; rows that no chat holds have press false', T, async (t) => {
  const { on } = await world(t);
  const { panelState } = await loadPanel();
  const { mailboxes } = await panelState(on);
  const pressOf = (bot, name) => byPair(mailboxes, bot, name)?.press;
  assert.equal(pressOf('kq', 'home'), true, 'kq/home, held by its Home Chat, found in Orca\'s list');
  assert.equal(pressOf('kq', 'review'), true, 'kq/review, a named chat');
  assert.equal(pressOf('shop-helper', 'home'), true, 'shop-helper/home');
  assert.equal(pressOf('shop-helper', 'desk'), true, 'shop-helper/desk, a named chat');
  assert.equal(pressOf('main', 'home'), false, 'the fallback, held by no chat');
  assert.equal(pressOf('qa', 'review'), false, 'qa/review, a notice waits, held by no chat');
});

test('panelState: press is the only difference that the switch makes to the state', T, async (t) => {
  const { opts, on, off } = await world(t);
  const { panelState } = await loadPanel();
  const without = (state) => ({ ...state, mailboxes: state.mailboxes.map(({ press: _press, ...row }) => row) });
  const offState = without(await panelState(off));
  assert.deepEqual(without(await panelState(on)), offState, 'on and off');
  assert.deepEqual(without(await panelState(opts)), offState, 'the default and off');
});

for (const [what, kqChats] of [
  ['has no Home Chat', chatsOf('kq', [{ id: OWN_S, home: false, title: 'Code review' }])],
  ['cannot be read', new Error('orca is not running')],
  ['refuses', { ok: false, error: { code: 'not_found', message: 'no such bot' } }],
]) {
  test(`panelState: with pressOn true, when Orca's list of kq ${what}, kq/home has press false; the named kq/review keeps press true`, T, async (t) => {
    const { on } = await world(t, { kqChats });
    const { panelState } = await loadPanel();
    const { mailboxes } = await panelState(on);
    assert.equal(byPair(mailboxes, 'kq', 'home').chat, null, 'set-up: the Home Chat\'s id was not found');
    assert.equal(byPair(mailboxes, 'kq', 'home').press, false);
    assert.equal(byPair(mailboxes, 'kq', 'review').press, true);
    assert.equal(byPair(mailboxes, 'shop-helper', 'home').press, true, 'shop-helper is not touched by kq\'s list');
  });
}

test('panelState: drawing the panel opens no chat, with the switch on, off or left out', T, async (t) => {
  const { seam, opts, on, off } = await world(t);
  const { panelState } = await loadPanel();
  await panelState(opts);
  await panelState(on);
  await panelState(off);
  assert.deepEqual(seam.opens, [], 'no bot chats open call');
});

// ------------------------------------------------------------ panelChange open: switched off

test('panelChange open: with pressOn false, a press on a held row opens nothing and says so', T, async (t) => {
  const { seam, off, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  const before = snapshot(store);
  for (const mailbox of ['kq/home', 'kq/review']) {
    const out = await panelChange({ action: 'open', mailbox }, off);
    assert.equal(out.status, 'not-opened', `${mailbox}: ${out.text}`);
    assert.match(out.text, NOT_OPENED, mailbox);
    assert.deepEqual(out.state, await panelState(off), `${mailbox}: the state after`);
  }
  assert.deepEqual(seam.opens, [], 'no bot chats open call');
  assert.deepEqual(snapshot(store), before, 'nothing in the store changes');
});

// ------------------------------------------------------------ panelChange open: by default (on since 2026-12-26)

test('panelChange open: with the switch omitted (the default, on), a press on kq/home opens kq\'s Home Chat by Orca\'s command, once, and a press on kq/review opens that chat', T, async (t) => {
  const { seam, opts, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  const before = snapshot(store);
  const home = await panelChange({ action: 'open', mailbox: 'kq/home' }, opts);
  assert.equal(home.status, 'opened', home.text);
  assert.equal(home.text, `Opened chat ${HOME_S}.`);
  assert.deepEqual(home.state, await panelState(opts), 'the state after');
  const review = await panelChange({ action: 'open', mailbox: 'kq/review' }, opts);
  assert.equal(review.status, 'opened', review.text);
  assert.equal(review.text, `Opened chat ${OWN_S}.`);
  assert.deepEqual(seam.opens, [openArgs(HOME_S, KQ_ID), openArgs(OWN_S, KQ_ID)], 'one bot chats open for each press, with --focus');
  assert.deepEqual(snapshot(store), before, 'nothing in the store changes');
  noHomeKey(seam.calls);
});

test('panelChange open: with the switch omitted (the default, on), a press on a mailbox that no chat holds does nothing', T, async (t) => {
  const { seam, opts } = await world(t);
  const { panelChange } = await loadPanel();
  for (const mailbox of ['main/home', 'qa/review']) {
    const out = await panelChange({ action: 'open', mailbox }, opts);
    assert.equal(out.status, 'not-opened', `${mailbox}: ${out.text}`);
    assert.match(out.text, NOT_OPENED, mailbox);
  }
  assert.deepEqual(seam.opens, [], 'no bot chats open call');
});

// ------------------------------------------------------------ panelChange open: switched on

test('Orca shows the title: with the switch on, a press on kq/home opens kq\'s Home Chat by Orca\'s command, once', T, async (t) => {
  const { seam, on } = await world(t);
  const { panelChange } = await loadPanel();
  const out = await panelChange({ action: 'open', mailbox: 'kq/home' }, on);
  assert.equal(out.status, 'opened', out.text);
  assert.equal(out.text, `Opened chat ${HOME_S}.`);
  assert.deepEqual(seam.opens, [openArgs(HOME_S, KQ_ID)], 'exactly one bot chats open, by the Home Chat\'s id and kq\'s Orca id, with --focus');
  noHomeKey(seam.calls);
});

test('panelChange open: with the switch on, a press on a named chat opens it by its Orca chat id and its bot\'s Orca id', T, async (t) => {
  const { seam, on } = await world(t);
  const { panelChange } = await loadPanel();
  const review = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
  assert.equal(review.status, 'opened', review.text);
  assert.equal(review.text, `Opened chat ${OWN_S}.`);
  const desk = await panelChange({ action: 'open', mailbox: 'shop-helper/desk' }, on);
  assert.equal(desk.status, 'opened', desk.text);
  assert.equal(desk.text, `Opened chat ${DESK_S}.`);
  const shop = await panelChange({ action: 'open', mailbox: 'shop-helper/home' }, on);
  assert.equal(shop.status, 'opened', shop.text);
  assert.deepEqual(seam.opens, [openArgs(OWN_S, KQ_ID), openArgs(DESK_S, HELPER_ID), openArgs(HELPER_S, HELPER_ID)]);
  noHomeKey(seam.calls);
});

test('panelChange open: the answer carries the state after the press, and the press changes nothing in the store', T, async (t) => {
  const { on, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  const before = snapshot(store);
  const stateBefore = await panelState(on);
  const out = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
  assert.equal(out.status, 'opened', out.text);
  assert.deepEqual(snapshot(store), before, 'friends, chats, messages and the rest stay as they were');
  assert.deepEqual(out.state, await panelState(on), 'the returned state is the state after the press');
  assert.deepEqual(out.state, stateBefore, 'no other part of the panel\'s state changes');
});

test('A mailbox that no chat holds: with the switch on, a press on it does nothing', T, async (t) => {
  const { seam, on, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  const before = snapshot(store);
  for (const mailbox of ['main/home', 'qa/review', 'kq/notes', 'ghost/home']) {
    const out = await panelChange({ action: 'open', mailbox }, on);
    assert.equal(out.status, 'not-opened', `${mailbox}: ${out.text}`);
    assert.match(out.text, NOT_OPENED, mailbox);
    assert.deepEqual(out.state, await panelState(on), `${mailbox}: the state after`);
  }
  assert.deepEqual(seam.opens, [], 'no bot chats open call');
  assert.deepEqual(snapshot(store), before);
});

for (const input of [
  { action: 'open' },
  { action: 'open', mailbox: '' },
  { action: 'open', mailbox: 'kq' },
  { action: 'open', mailbox: 'kq/' },
  { action: 'open', mailbox: '/home' },
  { action: 'open', mailbox: 'kq/home/extra' },
  { action: 'open', mailbox: '../kq/home' },
  { action: 'open', mailbox: 42 },
  { action: 'open', mailbox: null },
  { action: 'open', mailbox: ['kq', 'home'] },
]) {
  test(`panelChange open: with the switch on, ${JSON.stringify(input)} opens nothing`, T, async (t) => {
    const { seam, on } = await world(t);
    const { panelChange } = await loadPanel();
    const out = await panelChange(input, on);
    assert.equal(out.status, 'not-opened', out.text);
    assert.match(out.text, NOT_OPENED);
    assert.equal(out.state?.setup, true, 'the state is given');
    assert.deepEqual(seam.opens, []);
  });
}

// ------------------------------------------------------------ the bot is not one of Orca's bots

for (const [what, options] of [
  ['`orca worktree ps` lists no bot home', { ps: psOf([]) }],
  ['`orca worktree ps` fails', { ps: new Error('orca is not running') }],
  ['`orca worktree ps` refuses', { ps: { ok: false, error: { code: 'unavailable', message: 'down' } } }],
  ['kq\'s bot.json gives no id', { kqBotJson: { name: 'kq' } }],
  ['kq has no bot.json', { kqBotJson: null }],
]) {
  test(`panelChange open: with the switch on, when ${what}, a press on kq/review or kq/home opens nothing`, T, async (t) => {
    const { seam, on } = await world(t, options);
    const { panelChange } = await loadPanel();
    for (const mailbox of ['kq/review', 'kq/home']) {
      const out = await panelChange({ action: 'open', mailbox }, on);
      assert.equal(out.status, 'not-opened', `${mailbox}: ${out.text}`);
      assert.match(out.text, NOT_OPENED, mailbox);
    }
    assert.deepEqual(seam.opens, []);
    noHomeKey(seam.calls);
  });
}

// ------------------------------------------------------------ a home pair with no Home Chat in Orca's list

for (const [what, kqChats] of [
  ['has no Home Chat', chatsOf('kq', [{ id: OWN_S, home: false, title: 'Code review' }])],
  ['gives no chats', { ok: true, result: { bot: 'kq', chats: [] } }],
  ['cannot be read', new Error('orca is not running')],
  ['refuses', { ok: false, error: { code: 'not_found', message: 'no such bot' } }],
]) {
  test(`panelChange open: with the switch on, when Orca's list of kq ${what}, a press on kq/home opens nothing`, T, async (t) => {
    const { seam, on } = await world(t, { kqChats });
    const { panelChange } = await loadPanel();
    const out = await panelChange({ action: 'open', mailbox: 'kq/home' }, on);
    assert.equal(out.status, 'not-opened', out.text);
    assert.match(out.text, NOT_OPENED);
    assert.deepEqual(seam.opens, []);
    noHomeKey(seam.calls);
  });
}

// ------------------------------------------------------------ Orca's answer to the open

for (const [what, open] of [
  ['answers ok false', { ok: false, error: { code: 'not_found', message: 'no such chat' } }],
  ['answers ok "true" (not the value true)', { ok: 'true' }],
  ['answers an empty object', {}],
  ['answers null', null],
  ['throws', new Error('orca ended with 1')],
]) {
  test(`panelChange open: when Orca's open ${what}, the press says nothing was opened`, T, async (t) => {
    const { seam, on, store } = await world(t, { open });
    const { panelChange, panelState } = await loadPanel();
    const before = snapshot(store);
    const out = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
    assert.equal(out.status, 'not-opened', out.text);
    assert.match(out.text, NOT_OPENED);
    assert.deepEqual(seam.opens, [openArgs(OWN_S, KQ_ID)], 'it was tried once');
    assert.deepEqual(out.state, await panelState(on), 'the state after');
    assert.deepEqual(snapshot(store), before);
  });
}

// ------------------------------------------------------------ looked up when the press arrives

test('panelChange open: the chat is looked up when the press arrives: a name moved after the panel was drawn opens the chat that holds it now', T, async (t) => {
  const { seam, on, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  const drawn = await panelState(on);
  assert.equal(byPair(drawn.mailboxes, 'kq', 'review').chat, OWN_S, 'set-up: drawn with OWN_S');
  // kq/review goes to OWN2_S (by whoami in that chat) while the panel is open.
  assert.equal(setChat(store, { chat: OWN2_S, bot: 'kq', name: 'review', now: T0 }).status, 'set');
  const out = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
  assert.equal(out.status, 'opened', out.text);
  assert.equal(out.text, `Opened chat ${OWN2_S}.`);
  assert.deepEqual(seam.opens, [openArgs(OWN2_S, KQ_ID)], 'the chat that holds it now, not the drawn one');
});

test('panelChange open: a name given up after the panel was drawn opens nothing', T, async (t) => {
  const { seam, on, store } = await world(t);
  const { panelChange, panelState } = await loadPanel();
  assert.equal(byPair((await panelState(on)).mailboxes, 'kq', 'review').press, true, 'set-up: drawn with a press');
  store.db.prepare(`DELETE FROM chats WHERE bot = 'kq' AND name = 'review'`).run();
  const out = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
  assert.equal(out.status, 'not-opened', out.text);
  assert.match(out.text, NOT_OPENED);
  assert.deepEqual(seam.opens, []);
});

test('panelChange open: kq/home opens the chat that Orca\'s list marks home at the time of the press', T, async (t) => {
  let homeId = HOME_S;
  const { seam, on } = await world(t, {
    kqChats: () =>
      chatsOf('kq', [
        { id: homeId, home: true, title: 'Daily work' },
        { id: OWN_S, home: false, title: 'Code review' },
      ]),
  });
  const { panelChange, panelState } = await loadPanel();
  assert.equal(byPair((await panelState(on)).mailboxes, 'kq', 'home').chat, HOME_S, 'set-up: drawn with the old Home Chat');
  homeId = NEW_HOME_S; // `orca bot new-chat` made a new Home Chat
  const out = await panelChange({ action: 'open', mailbox: 'kq/home' }, on);
  assert.equal(out.status, 'opened', out.text);
  assert.equal(out.text, `Opened chat ${NEW_HOME_S}.`);
  assert.deepEqual(seam.opens, [openArgs(NEW_HOME_S, KQ_ID)]);
  noHomeKey(seam.calls);
});

// ------------------------------------------------------------ not set up, and the other actions

test('panelChange open: not set up, it is refused as today and Orca is not asked to open anything', T, async (t) => {
  const s = scratch(t, 'orca-press-none-');
  const home = path.join(s.dir, 'home');
  makeBotFolder(home, 'kq', KQ_ID);
  const seam = pressSeam({ ps: psOf([botHome(path.join(home, '.orca', 'bots', 'kq'), 'kq')]) });
  const { panelChange } = await loadPanel();
  for (const pressOn of [undefined, true]) {
    const out = await panelChange({ action: 'open', mailbox: 'kq/home' }, { home, orca: seam.orca, clock: CLOCK, ...(pressOn === undefined ? {} : { pressOn }) });
    assert.deepEqual(out, { status: 'refused', text: 'Heyfleet is not set up for Orca', state: { setup: false } });
  }
  assert.deepEqual(seam.opens, []);
});

test('panelChange: with the switch on, copy still works and an unknown action is still refused, opening nothing', T, async (t) => {
  const { seam, on, store } = await world(t);
  const { panelChange } = await loadPanel();
  const before = snapshot(store);
  const copied = [];
  const copiedOut = await panelChange({ action: 'copy' }, { ...on, copy: (text) => { copied.push(text); } });
  assert.equal(copiedOut.status, 'ok');
  assert.equal(copied.length, 1);
  for (const input of [{ action: 'nope', mailbox: 'kq/home' }, { action: 'opened', mailbox: 'kq/home' }, { mailbox: 'kq/home' }]) {
    const out = await panelChange(input, on);
    assert.equal(out.status, 'refused', `${JSON.stringify(input)}: ${out.text}`);
  }
  assert.deepEqual(seam.opens, []);
  assert.deepEqual(snapshot(store), before);
});

// ------------------------------------------------------------ bin/panel.js

test('bin/panel.js answerRequest: change open passes to panelChange with the default switch (on since 2026-12-26): kq/home is opened once', T, async (t) => {
  // The panel reads Date.now: held inside the hour for which the waiting
  // notice of the world lives (2027-01-02).
  t.mock.timers.enable({ apis: ['Date'], now: CLOCK() });
  const { s, seam, home } = await world(t);
  // Only a failed run closes what the code under test left open, before the
  // folder goes: on a passing run a missing close stays visible (2027-01-02).
  const used = sqliteInUse(t);
  let passed = false;
  s.onCleanup(() => {
    if (!passed) for (const db of used) if (db.isOpen) db.close();
  });
  const { answerRequest } = await loadBin();
  const out = await answerRequest({ op: 'change', input: { action: 'open', mailbox: 'kq/home' } }, { home, orca: seam.orca });
  assert.equal(out.status, 'opened', out.text);
  assert.equal(out.text, `Opened chat ${HOME_S}.`);
  assert.equal(out.state?.setup, true);
  assert.equal(byPair(out.state.mailboxes, 'kq', 'home').press, true, 'kq/home: press true');
  assert.equal(byPair(out.state.mailboxes, 'main', 'home').press, false, 'main/home, held by no chat: press false');
  assert.equal(byPair(out.state.mailboxes, 'qa', 'review')?.press, false, 'qa/review, held by no chat: press false');
  assert.deepEqual(seam.opens, [openArgs(HOME_S, KQ_ID)]);
  noHomeKey(seam.calls);
  passed = true;
});

// Every SQLite handle used from here to the end of test t (2027-01-02).
function sqliteInUse(t) {
  const used = new Set();
  for (const name of ['exec', 'prepare']) {
    const real = DatabaseSync.prototype[name];
    t.mock.method(DatabaseSync.prototype, name, function (...args) {
      used.add(this);
      return real.apply(this, args);
    });
  }
  return used;
}

test('bin/panel.js answerRequest: state with the default switch gives the held rows press true and the rows that no chat holds press false', T, async (t) => {
  // The panel reads Date.now: held inside the hour for which the waiting
  // notice of the world lives (2027-01-02).
  t.mock.timers.enable({ apis: ['Date'], now: CLOCK() });
  const { s, seam, home } = await world(t);
  // Only a failed run closes what the code under test left open, before the
  // folder goes: on a passing run a missing close stays visible (2027-01-02).
  const used = sqliteInUse(t);
  let passed = false;
  s.onCleanup(() => {
    if (!passed) for (const db of used) if (db.isOpen) db.close();
  });
  const { answerRequest } = await loadBin();
  const out = await answerRequest({ op: 'state' }, { home, orca: seam.orca });
  assert.equal(out.setup, true);
  assert.ok(out.mailboxes.length >= 5);
  const pressOf = (bot, name) => byPair(out.mailboxes, bot, name)?.press;
  assert.equal(pressOf('kq', 'home'), true, 'kq/home');
  assert.equal(pressOf('kq', 'review'), true, 'kq/review');
  assert.equal(pressOf('shop-helper', 'home'), true, 'shop-helper/home');
  assert.equal(pressOf('shop-helper', 'desk'), true, 'shop-helper/desk');
  assert.equal(pressOf('main', 'home'), false, 'main/home, held by no chat');
  assert.equal(pressOf('qa', 'review'), false, 'qa/review, held by no chat');
  assert.deepEqual(seam.opens, [], 'drawing the state opens no chat');
  passed = true;
});

// ------------------------------------------------------------ Orca's id shape (review of 2026-12-26)

// The Orca chat id and the Orca bot id of a press must both have Orca's id
// shape, a lowercase UUID, as plugins/orca/lib/caller.js and deliver.js
// require, before any `orca` call of the press: a flag-shaped or malformed
// value never reaches Orca's command line. A row whose chat id has another
// shape has no press.
const BAD_IDS = [
  ['--help', '--help'],
  ['--environment=x', '--environment=x'],
  ['-x', '-x'],
  ['an uppercase UUID', 'C0FFEE00-0000-4000-8000-00000000000C'],
  ['a UUID with a trailing newline', 'c0ffee00-0000-4000-8000-00000000000c\n'],
  ['a UUID with a space', 'c0ffee00-0000-4000-8000-00000000000c '],
  ['chat:<uuid>', 'chat:c0ffee00-0000-4000-8000-00000000000c'],
  ['a short hex string', 'c0ffee00'],
];
const listCalls = (calls, botId) =>
  calls.map(strip).filter((c) => c[0] === 'bot' && c[1] === 'chats' && c[2] !== 'open' && c[c.indexOf('--bot') + 1] === botId && c.includes('--all'));

for (const [what, bad] of BAD_IDS) {
  test(`id shape: a named chat whose chat id is ${what} is not opened, and Orca gets no bot chats open`, T, async (t) => {
    const { seam, on, store } = await world(t);
    assert.equal(setChat(store, { chat: bad, bot: 'kq', name: 'review', now: T0 }).status, 'set', 'set-up: the odd id holds kq/review');
    const { panelChange } = await loadPanel();
    const out = await panelChange({ action: 'open', mailbox: 'kq/review' }, on);
    assert.equal(out.status, 'not-opened', out.text);
    assert.match(out.text, NOT_OPENED);
    assert.deepEqual(seam.opens, [], 'no bot chats open call');
  });

  test(`id shape: with pressOn true, the row of a named chat whose chat id is ${what} has press false`, T, async (t) => {
    const { on, store } = await world(t);
    assert.equal(setChat(store, { chat: bad, bot: 'kq', name: 'review', now: T0 }).status, 'set', 'set-up: the odd id holds kq/review');
    const { panelState } = await loadPanel();
    const { mailboxes } = await panelState(on);
    assert.equal(byPair(mailboxes, 'kq', 'review').chat, bad, 'set-up: the row shows that chat');
    assert.equal(byPair(mailboxes, 'kq', 'review').press, false);
    assert.equal(byPair(mailboxes, 'shop-helper', 'desk').press, true, 'a good id beside it keeps its press');
  });

  test(`id shape: when Orca's list gives a Home Chat id that is ${what}, kq/home is not opened, and Orca gets no bot chats open`, T, async (t) => {
    const { seam, on } = await world(t, {
      kqChats: chatsOf('kq', [{ id: bad, home: true, title: 'Daily work' }, { id: OWN_S, home: false, title: 'Code review' }]),
    });
    const { panelChange } = await loadPanel();
    const out = await panelChange({ action: 'open', mailbox: 'kq/home' }, on);
    assert.equal(out.status, 'not-opened', out.text);
    assert.match(out.text, NOT_OPENED);
    assert.deepEqual(seam.opens, [], 'no bot chats open call');
  });

  test(`id shape: with pressOn true, when Orca's list gives a Home Chat id that is ${what}, kq/home has press false`, T, async (t) => {
    const { on } = await world(t, {
      kqChats: chatsOf('kq', [{ id: bad, home: true, title: 'Daily work' }, { id: OWN_S, home: false, title: 'Code review' }]),
    });
    const { panelState } = await loadPanel();
    const { mailboxes } = await panelState(on);
    assert.equal(byPair(mailboxes, 'kq', 'home').press, false);
    assert.equal(byPair(mailboxes, 'kq', 'review').press, true, 'kq\'s named chat with a good id keeps its press');
  });

  for (const mailbox of ['kq/review', 'kq/home']) {
    test(`id shape: when kq's bot.json id is ${what}, ${mailbox} is not opened, and the press asks Orca for no chat list`, T, async (t) => {
      // Orca answers for the odd id as for a real bot, so only the shape check stops the press.
      const { seam, on } = await world(t, {
        kqBotJson: { id: bad, name: 'kq' },
        extraChats: {
          [bad]: chatsOf('kq', [{ id: HOME_S, home: true, title: 'Daily work' }, { id: OWN_S, home: false, title: 'Code review' }]),
        },
      });
      const { panelChange, panelState } = await loadPanel();
      const before = seam.calls.length;
      const out = await panelChange({ action: 'open', mailbox }, on);
      const byChange = listCalls(seam.calls.slice(before), bad).length;
      // The state after the press lists chats as panelState does; the press itself lists none.
      const mid = seam.calls.length;
      await panelState(on);
      const byState = listCalls(seam.calls.slice(mid), bad).length;
      assert.deepEqual(seam.opens, [], 'no bot chats open call');
      assert.equal(out.status, 'not-opened', out.text);
      assert.match(out.text, NOT_OPENED);
      assert.equal(byChange - byState, 0, 'the press made no bot chats --all call with the odd id');
    });
  }
}
