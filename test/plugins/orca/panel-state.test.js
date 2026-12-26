// Tests of Orca's panel data and changes: plugins/orca/lib/panel.js
// panelState({ home, orca, clock }) and panelChange(input, { home, orca, clock, copy }).
// Written from the requirement, not from the code: spec chat-views "The panel
// of an app" (what it shows; every change does exactly what the same change by
// the agent does, `friends` `add`, `remove` and `jobs`, and is recorded the
// same way; scenarios "The switch", "The line beside the switch", "Remove",
// "Changed by the agent while the panel is open"; the panel takes, gives and
// moves no name); design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 5, 26 and 40.
//
// The home is set up for Orca as the server tests set it up (helpers.js
// orcaStore with identity A, friends B and C). The tools to compare with are
// made with createTools on the same store, as plugins/orca/bin/server.js
// makes them. For "does what friends does", two homes are built the same way:
// the panel changes one, the tool the other, and the answers and rows are
// compared.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createTools, AT_ONCE_LINE } from '../../../core/tools.js';
import { LOGIN_KEY } from '../../../core/login.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE, HOUR, ACCOUNT_A } from '../../core/helpers/messages.js';
import { peer, codeOf, keptHelloOn, idText } from '../../core/helpers/peers.js';
import {
  A, B, C, KQ_ID, HOME_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, listTree,
} from './helpers.js';

const T = { timeout: 30_000 };
const ADDRESS = 'owner/mac-a/orca'; // config person/machine of writeOrcaIdentity
const B_ADDRESS = 'owner/mac-b/codex'; // B's card address
const C_ADDRESS = 'owner/mac-c/orca'; // C's card address
// One who added this side and was not added back; no card of it is here, so
// adding it waits for the card at once, with no mailroom.
const D = peer(0xd1, 'sam/desk/codex');
const CLOCK = () => T0 + 10 * MINUTE;

async function loadPanel() {
  return import('../../../plugins/orca/lib/panel.js');
}

// A home set up for Orca: identity A, friends B and C, a kept hello from D,
// a notice from C, kq as an Orca bot holding its home. The lease is free.
async function world(t, { prefix = 'orca-panel-st-' } = {}) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: T0, identity: true });
  keptHelloOn(ctx.store, A, D, { now: T0 - HOUR });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  await ctx.seed([{ n: 1, from: C, toBot: 'kq', toChat: '' }], { now: T0 + 2 * MINUTE });
  ctx.lease.release();
  const fake = fakeOrca({
    ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]),
    chats: { [KQ_ID]: chatsOf('kq', [{ id: HOME_S, home: true, title: 'Daily work' }]) },
  });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 200,
    pollMs: 10,
    kick: () => {},
    clock: CLOCK,
  });
  return { s, home, store: ctx.store, fake, tools, opts: { home, orca: fake.orca, clock: CLOCK } };
}

const rows = (store, sql) => store.db.prepare(sql).all().map((r) => ({ ...r }));
// outstanding_request is a random request id, different in each home.
const friendsRows = (store) =>
  rows(store, 'SELECT * FROM friends ORDER BY id').map(({ outstanding_request: request, ...row }) => ({ ...row, outstanding: request !== null }));
// The time of an audit row is the store's own clock, not the tools' clock.
const auditRows = (store) => rows(store, 'SELECT direction, id, kind, from_id, to_id, account, outcome, result FROM audit ORDER BY seq');
const chatsRows = (store) => rows(store, 'SELECT * FROM chats ORDER BY chat_id');
// A request id in a payload is random, different in each home.
const outboxRows = (store) =>
  rows(store, 'SELECT kind, payload, status, result, created FROM outbox ORDER BY seq').map((row) => {
    const { request: _request, ...payload } = JSON.parse(row.payload ?? 'null') ?? {};
    return { ...row, payload };
  });
const messagesRows = (store) => rows(store, 'SELECT message_id, from_id, state, removed FROM messages ORDER BY message_id');
// The audit names a friend by its id in hex; the friends and messages tables by idText.
const hexOf = (who) => Buffer.from(who.id).toString('hex');

function snapshot(store) {
  const out = {};
  for (const { name } of store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()) {
    out[name] = rows(store, `SELECT * FROM "${name}"`);
  }
  return out;
}

// ------------------------------------------------------------ panelState

test('panelState: { setup: false } when Heyfleet is not set up for Orca, and nothing is created in the home', T, async (t) => {
  const s = scratch(t, 'orca-panel-none-');
  const home = path.join(s.dir, 'home');
  makeBotFolder(home, 'kq', KQ_ID);
  const before = listTree(home);
  const { panelState } = await loadPanel();
  const fake = fakeOrca();
  assert.deepEqual(await panelState({ home, orca: fake.orca, clock: CLOCK }), { setup: false });
  assert.deepEqual(listTree(home), before, 'no file or folder is made');
});

test('panelState: set up, it says Orca, connected, the address, the whole friend code and the line beside the switch', T, async (t) => {
  const { opts } = await world(t);
  const { panelState } = await loadPanel();
  const state = await panelState(opts);
  assert.equal(state.setup, true);
  assert.equal(state.app, 'Orca');
  assert.equal(state.connected, true);
  assert.equal(state.problem, null);
  assert.equal(state.address, ADDRESS);
  assert.equal(state.code, codeOf(A));
  assert.equal(state.atOnceLine, AT_ONCE_LINE);
  assert.ok(Array.isArray(state.mailboxes), 'mailboxes is a list');
});

test('panelState: friends and addedYou are exactly what the friends tool lists on the same store', T, async (t) => {
  const { opts, tools } = await world(t);
  const { panelState } = await loadPanel();
  const state = await panelState(opts);
  const listed = await tools.friends({ action: 'list' });
  assert.deepEqual(state.friends, listed.friends);
  assert.deepEqual(state.addedYou, listed.addedYou);
  // the world really has both kinds
  assert.deepEqual(state.friends.map((f) => f.address).sort(), [B_ADDRESS, C_ADDRESS]);
  for (const f of state.friends) assert.equal(f.jobs, 'ask', `${f.address} starts as ask`);
  assert.deepEqual(state.addedYou.map((x) => x.code), [codeOf(D)]);
});

test('panelState: a Google login that counts as failed makes connected false, with a short problem text', T, async (t) => {
  const { opts, store } = await world(t);
  store.setState(LOGIN_KEY, String(T0));
  const { panelState } = await loadPanel();
  const state = await panelState(opts);
  assert.equal(state.setup, true);
  assert.equal(state.connected, false);
  assert.equal(typeof state.problem, 'string');
  assert.ok(state.problem.length > 0 && state.problem.length <= 200, `a short text: ${state.problem}`);
});

test('panelState: nothing is written to the store', T, async (t) => {
  const { opts, store } = await world(t);
  const before = snapshot(store);
  const { panelState } = await loadPanel();
  await panelState(opts);
  assert.deepEqual(snapshot(store), before);
});

test('Changed by the agent while the panel is open: the next panelState shows the tool\'s change', T, async (t) => {
  const { opts, tools } = await world(t);
  const { panelState } = await loadPanel();
  const jobsOf = (state) => state.friends.find((f) => f.address === B_ADDRESS).jobs;
  assert.equal(jobsOf(await panelState(opts)), 'ask');
  await tools.friends({ action: 'jobs', address: B_ADDRESS, start: 'at-once' });
  assert.equal(jobsOf(await panelState(opts)), 'at-once');
  await tools.friends({ action: 'jobs', address: B_ADDRESS, start: 'ask' });
  assert.equal(jobsOf(await panelState(opts)), 'ask');
});

// ------------------------------------------------------------ panelChange

// The panel changes one home, the friends tool the other, built the same way.
async function twins(t) {
  const panel = await world(t, { prefix: 'orca-panel-twin-p-' });
  const tool = await world(t, { prefix: 'orca-panel-twin-t-' });
  return { panel, tool };
}

function sameRows(a, b, what) {
  assert.deepEqual(friendsRows(a), friendsRows(b), `${what}: the same friends rows`);
  assert.deepEqual(auditRows(a), auditRows(b), `${what}: the same audit rows`);
  // set_at of the home rows is the time each home was built
  const pairs = (store) => chatsRows(store).map(({ chat_id: chat, bot, name }) => ({ chat, bot, name }));
  assert.deepEqual(pairs(a), pairs(b), `${what}: the same chats rows`);
  assert.deepEqual(messagesRows(a), messagesRows(b), `${what}: the same message rows`);
  assert.deepEqual(outboxRows(a), outboxRows(b), `${what}: the same outbox rows`);
}

test('The switch: jobs to at-once does what friends jobs does; friends list shows at-once, with an audit row; the state is the one after', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange, panelState } = await loadPanel();
  const chatsBefore = chatsRows(panel.store);
  const input = { action: 'jobs', address: B_ADDRESS, start: 'at-once' };
  const byPanel = await panelChange(input, panel.opts);
  const byTool = await tool.tools.friends(input);
  assert.equal(byPanel.status, byTool.status);
  assert.equal(byPanel.status, 'ok');
  assert.equal(byPanel.text, byTool.text);
  sameRows(panel.store, tool.store, 'jobs');
  const listed = await panel.tools.friends({ action: 'list' });
  assert.equal(listed.friends.find((f) => f.address === B_ADDRESS).jobs, 'at-once');
  assert.deepEqual(
    rows(panel.store, `SELECT kind, from_id, outcome FROM audit WHERE kind = 'jobs'`),
    [{ kind: 'jobs', from_id: hexOf(B), outcome: 'at-once' }],
  );
  assert.deepEqual(byPanel.state, await panelState(panel.opts), 'the returned state is the state after the change');
  assert.equal(byPanel.state.friends.find((f) => f.address === B_ADDRESS).jobs, 'at-once');
  assert.deepEqual(chatsRows(panel.store), chatsBefore, 'no name is taken, given or moved');
});

test('The switch back: jobs to ask after at-once does what friends jobs does', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange } = await loadPanel();
  for (const start of ['at-once', 'ask']) {
    const input = { action: 'jobs', address: B_ADDRESS, start };
    const byPanel = await panelChange(input, panel.opts);
    const byTool = await tool.tools.friends(input);
    assert.equal(byPanel.status, byTool.status);
    assert.equal(byPanel.text, byTool.text);
  }
  sameRows(panel.store, tool.store, 'jobs twice');
  assert.equal((await panel.tools.friends({ action: 'list' })).friends.find((f) => f.address === B_ADDRESS).jobs, 'ask');
});

test('jobs for an address with no friend is refused as friends jobs refuses it, and changes nothing', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange } = await loadPanel();
  const before = snapshot(panel.store);
  const input = { action: 'jobs', address: 'sam/desk/codex', start: 'at-once' };
  const byPanel = await panelChange(input, panel.opts);
  const byTool = await tool.tools.friends(input);
  assert.equal(byPanel.status, 'refused');
  assert.equal(byPanel.status, byTool.status);
  assert.equal(byPanel.text, byTool.text);
  assert.deepEqual(snapshot(panel.store), before);
});

test('Remove: removes the friend as friends remove does, and its rows stay', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange, panelState } = await loadPanel();
  const chatsBefore = chatsRows(panel.store);
  const input = { action: 'remove', code: codeOf(C) };
  const byPanel = await panelChange(input, panel.opts);
  const byTool = await tool.tools.friends(input);
  assert.equal(byPanel.status, 'removed');
  assert.equal(byPanel.status, byTool.status);
  assert.equal(byPanel.text, byTool.text);
  sameRows(panel.store, tool.store, 'remove');
  // its record stays: the friends row (now removed) and its message
  assert.equal(rows(panel.store, `SELECT state FROM friends WHERE id = '${idText(C.id)}'`)[0]?.state, 'removed');
  assert.equal(messagesRows(panel.store).filter((m) => m.from_id === idText(C.id)).length, 1, 'the message from C stays');
  const listed = await panel.tools.friends({ action: 'list' });
  assert.ok(!listed.friends.some((f) => f.code === codeOf(C)), 'C is no longer listed as a friend');
  assert.deepEqual(byPanel.state, await panelState(panel.opts), 'the returned state is the state after the change');
  assert.ok(!byPanel.state.friends.some((f) => f.code === codeOf(C)));
  assert.deepEqual(chatsRows(panel.store), chatsBefore, 'no name is taken, given or moved');
});

test('add of an "added you" entry\'s code does what friends add does; the entry leaves addedYou', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange, panelState } = await loadPanel();
  const chatsBefore = chatsRows(panel.store);
  const entry = (await panelState(panel.opts)).addedYou[0];
  assert.equal(entry.code, codeOf(D), 'set-up: D added this side');
  const input = { action: 'add', code: entry.code };
  const byPanel = await panelChange(input, panel.opts);
  const byTool = await tool.tools.friends(input);
  assert.equal(byPanel.status, byTool.status);
  assert.equal(byPanel.text, byTool.text);
  sameRows(panel.store, tool.store, 'add');
  assert.deepEqual(
    rows(panel.store, `SELECT kind, payload, status FROM outbox WHERE kind = 'add' AND status = 'pending'`),
    [{ kind: 'add', payload: JSON.stringify({ code: codeOf(D) }), status: 'pending' }],
    'the add waits in the outbox, as after friends add',
  );
  const listed = await panel.tools.friends({ action: 'list' });
  assert.deepEqual(byPanel.state.friends, listed.friends);
  assert.deepEqual(byPanel.state.addedYou, listed.addedYou);
  assert.ok(!byPanel.state.addedYou.some((x) => x.code === codeOf(D)), 'D is no longer under added you');
  assert.ok(byPanel.state.friends.some((f) => f.code === codeOf(D)), 'D is listed among the friends');
  assert.deepEqual(chatsRows(panel.store), chatsBefore, 'no name is taken, given or moved');
});

test('add of this identity\'s own code is refused as friends add refuses it', T, async (t) => {
  const { panel, tool } = await twins(t);
  const { panelChange } = await loadPanel();
  const input = { action: 'add', code: codeOf(A) };
  const byPanel = await panelChange(input, panel.opts);
  const byTool = await tool.tools.friends(input);
  assert.equal(byPanel.status, 'refused');
  assert.equal(byPanel.text, byTool.text);
  sameRows(panel.store, tool.store, 'own code');
});

test('copy hands this identity\'s whole friend code to the injected copy function', T, async (t) => {
  const { opts, store } = await world(t);
  const { panelChange } = await loadPanel();
  const before = snapshot(store);
  const copied = [];
  const out = await panelChange({ action: 'copy' }, { ...opts, copy: (text) => { copied.push(text); } });
  assert.equal(out.status, 'ok');
  assert.deepEqual(copied, [codeOf(A)]);
  assert.deepEqual(snapshot(store), before, 'copy changes nothing in the store');
});

for (const input of [
  { action: 'nope' },
  { action: 'connect' },
  { action: 'confirm', code: 'AAAA' },
  { action: 'list' },
  { action: 'mailboxes' },
  { action: 'whoami', name: 'kq', chat: 'review' },
  {},
]) {
  test(`panelChange refuses ${JSON.stringify(input)} and changes nothing`, T, async (t) => {
    const { opts, store } = await world(t);
    const { panelChange } = await loadPanel();
    const before = snapshot(store);
    const copied = [];
    const out = await panelChange(input, { ...opts, copy: (text) => { copied.push(text); } });
    assert.equal(out.status, 'refused');
    assert.deepEqual(snapshot(store), before);
    assert.deepEqual(copied, [], 'nothing is copied');
  });
}
