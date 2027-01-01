// Tests of the tool `friends` with the action `jobs`, the jobs setting in
// `friends` `list`, and the actions that the tool takes (core/tools.js).
// Written from the requirement, not from the code: spec identity-and-friends
// "Each friend's jobs ask first or start at once" (scenarios "Set by words",
// "Set in the panel" as far as the list goes, "No friend there, or two";
// "Setting the value that holds already SHALL be no error"; the answer for
// at-once carries the line under the buttons of the choice) and "Friend
// states shown to the owner" (ask or at-once on each friend entry);
// harness-plugins "The same tools everywhere" (`jobs` with address and start);
// design.md of the change hand-over-jobs-with-trust-per-friend, decisions 2,
// 15 and 26.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as toolsModule from '../../core/tools.js';
import * as friendsModule from '../../core/friends.js';
import { A, B, C, NOW, MINUTE, ACCOUNT_A, ACCOUNT_B, setup } from './helpers/messages.js';
import { ACCOUNT, peer, codeOf, putCard, befriendOn, addOn, keptHelloOn } from './helpers/peers.js';

const { createTools } = toolsModule;
const { removeFriend } = friendsModule;
const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const ADDRESS_B = 'owner/mac-b/codex'; // B's card address (helpers/messages.js)

const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const atOnceText = (address) => `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}`;
const askText = (address) => `Jobs from ${address} now wait for your user each time.`;
// The API and the audit name a friend by its id as 32 lowercase hex characters.
const hexOf = (who) => Buffer.from(who.id).toString('hex');

function friendJobs(store, who) {
  assert.equal(typeof friendsModule.friendJobs, 'function', 'core/friends.js must export friendJobs');
  return friendsModule.friendJobs(store, hexOf(who));
}

// A's store and its tools, as in tools.test.js.
function home(t, over = {}) {
  const ctx = setup(t, { prefix: 'jobs-tool-', acquire: false, storeNow: () => NOW });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 200,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    ...over,
  });
  return { ...ctx, tools };
}

const jobsAudit = (store) =>
  store.db.prepare(`SELECT direction, kind, from_id, outcome FROM audit WHERE kind = 'jobs' ORDER BY seq`).all().map((r) => ({ ...r }));
const friendsTable = (store) => store.db.prepare('SELECT * FROM friends ORDER BY id').all().map((r) => ({ ...r }));

// ============================================================ the export

test('AT_ONCE_LINE is the line under the buttons of the choice, word for word', () => {
  assert.equal(toolsModule.AT_ONCE_LINE, AT_ONCE_LINE);
});

// ============================================================ jobs

test('Set by words: jobs with at-once answers ok, the address, the setting and the sentence with the line; the store says at-once; one audit row', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  const out = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  assert.deepEqual(out, { status: 'ok', address: ADDRESS_B, jobs: 'at-once', text: atOnceText(ADDRESS_B) });
  assert.equal(friendJobs(store, B).jobs, 'at-once');
  assert.deepEqual(jobsAudit(store), [{ direction: 'in', kind: 'jobs', from_id: hexOf(B), outcome: 'at-once' }]);
});

test('the same value twice is no error: the same answer, and no second audit row', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  const first = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  const again = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  assert.deepEqual(again, first);
  assert.equal(jobsAudit(store).length, 1);
  const ask = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'ask' });
  const askAgain = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'ask' });
  assert.deepEqual(ask, { status: 'ok', address: ADDRESS_B, jobs: 'ask', text: askText(ADDRESS_B) });
  assert.deepEqual(askAgain, ask);
  assert.deepEqual(jobsAudit(store).map((r) => r.outcome), ['at-once', 'ask']);
});

test('a new friend set to ask answers ok with the ask sentence, and writes no audit row', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  const out = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'ask' });
  assert.deepEqual(out, { status: 'ok', address: ADDRESS_B, jobs: 'ask', text: askText(ADDRESS_B) });
  assert.deepEqual(jobsAudit(store), []);
});

test('Set back: at-once, then ask; the list shows each in turn', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  const listed = async () => (await tools.friends({ action: 'list' })).friends.find((f) => f.code === codeOf(B)).jobs;
  assert.equal(await listed(), 'ask', 'a new friend is ask');
  await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  assert.equal(await listed(), 'at-once');
  await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'ask' });
  assert.equal(await listed(), 'ask');
  assert.equal(friendJobs(store, B).jobs, 'ask');
});

for (const address of ['owner/mac-b', 'owner/mac-b/codex/kq', 'owner/mac-b/codex/kq/home', 'owner', '', undefined, null, 5, ['owner', 'mac-b', 'codex']]) {
  test(`jobs refuses the address ${JSON.stringify(address)}: give the address as person/machine/app`, T, async (t) => {
    const { store, tools } = home(t);
    befriendOn(store, A, B);
    const before = friendsTable(store);
    const out = await tools.friends({ action: 'jobs', address, start: 'at-once' });
    assert.deepEqual(out, { status: 'refused', text: 'give the address as person/machine/app' });
    assert.deepEqual(friendsTable(store), before);
    assert.deepEqual(jobsAudit(store), []);
  });
}

for (const start of ['yes', 'AT-ONCE', 'at once', 'atonce', 'Ask', '', undefined, null, true, 1]) {
  test(`jobs refuses start ${JSON.stringify(start)}: start must be ask or at-once`, T, async (t) => {
    const { store, tools } = home(t);
    befriendOn(store, A, B);
    const before = friendsTable(store);
    const out = await tools.friends({ action: 'jobs', address: ADDRESS_B, start });
    assert.deepEqual(out, { status: 'refused', text: 'start must be ask or at-once' });
    assert.deepEqual(friendsTable(store), before);
    assert.deepEqual(jobsAudit(store), []);
  });
}

test('No friend there: an address nobody holds, an added peer, a kept hello and a removed friend; nothing changes', T, async (t) => {
  const { store, tools } = home(t);
  const D = peer(0x51, 'owner/mac-d/codex');
  const E = peer(0x52, 'owner/mac-e/codex');
  putCard(store, C);
  addOn(store, A, C); // added, with its card at owner/mac-c/orca
  befriendOn(store, A, D);
  removeFriend(store, { peerId: D.id, now: NOW - MINUTE });
  putCard(store, E);
  keptHelloOn(store, A, E);
  const before = friendsTable(store);
  for (const address of ['owner/mac-z/codex', 'owner/mac-c/orca', 'owner/mac-d/codex', 'owner/mac-e/codex']) {
    for (const start of ['at-once', 'ask']) {
      const out = await tools.friends({ action: 'jobs', address, start });
      assert.deepEqual(out, { status: 'refused', text: `no friend at ${address}; nothing was changed` }, `${address} ${start}`);
    }
  }
  assert.deepEqual(friendsTable(store), before);
  assert.deepEqual(jobsAudit(store), []);
});

test('Two friends there: more than one friend at the address; nothing changes for either', T, async (t) => {
  const { store, tools } = home(t);
  const SAME = 'owner/mac-s/codex';
  const P1 = peer(0x53, SAME);
  const P2 = peer(0x54, SAME);
  befriendOn(store, A, P1);
  befriendOn(store, A, P2);
  const before = friendsTable(store);
  for (const start of ['at-once', 'ask']) {
    const out = await tools.friends({ action: 'jobs', address: SAME, start });
    assert.deepEqual(out, { status: 'refused', text: `more than one friend at ${SAME}; nothing was changed` });
  }
  assert.deepEqual(friendsTable(store), before);
  assert.deepEqual(jobsAudit(store), []);
  assert.equal(friendJobs(store, P1).jobs, 'ask');
  assert.equal(friendJobs(store, P2).jobs, 'ask');
});

test('one friend and one added peer at the same address: the friend is set', T, async (t) => {
  const { store, tools } = home(t);
  const SAME = 'owner/mac-s/codex';
  const P1 = peer(0x55, SAME);
  const P2 = peer(0x56, SAME);
  befriendOn(store, A, P1);
  putCard(store, P2);
  addOn(store, A, P2);
  const out = await tools.friends({ action: 'jobs', address: SAME, start: 'at-once' });
  assert.equal(out.status, 'ok', out.text);
  assert.equal(friendJobs(store, P1).jobs, 'at-once');
});

test('jobs ignores a code, and leaves another friend as it is', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  befriendOn(store, A, C);
  const out = await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once', code: codeOf(C) });
  assert.equal(out.status, 'ok', out.text);
  assert.equal(friendJobs(store, B).jobs, 'at-once');
  assert.equal(friendJobs(store, C).jobs, 'ask');
});

test('Removed and added again through the tools: remove and add of the code; the friend is ask again', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  const removed = await tools.friends({ action: 'remove', code: codeOf(B) });
  assert.equal(removed.status, 'removed', removed.text);
  assert.deepEqual(await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'ask' }), {
    status: 'refused',
    text: `no friend at ${ADDRESS_B}; nothing was changed`,
  });
  befriendOn(store, A, B, { now: NOW + MINUTE, card: false });
  assert.equal(friendJobs(store, B).jobs, 'ask');
  const listed = (await tools.friends({ action: 'list' })).friends.find((f) => f.code === codeOf(B));
  assert.equal(listed.jobs, 'ask');
});

// ============================================================ list

test('list: a friend entry has jobs, other entries have none; each friend line gives it right after the account', T, async (t) => {
  const { store, tools } = home(t);
  const D = peer(0x57, 'owner/mac-d/codex');
  befriendOn(store, A, B);
  befriendOn(store, A, D);
  putCard(store, C);
  addOn(store, A, C);
  await tools.friends({ action: 'jobs', address: ADDRESS_B, start: 'at-once' });
  const waiting = await tools.friends({ action: 'add', code: codeOf(peer(0x58, 'owner/mac-w/codex')) });
  assert.equal(waiting.status, 'waiting-for-card', waiting.text);

  const out = await tools.friends({ action: 'list' });
  const byCode = new Map(out.friends.map((f) => [f.code, f]));
  assert.equal(byCode.get(codeOf(B)).jobs, 'at-once');
  assert.equal(byCode.get(codeOf(D)).jobs, 'ask');
  for (const f of out.friends.filter((x) => x.state !== 'friend')) {
    assert.equal(Object.hasOwn(f, 'jobs'), false, `${f.state} has no jobs field`);
  }
  const lines = out.text.split('\n');
  assert.ok(lines.includes(`${ADDRESS_B} — friend — ${codeOf(B)} — account ${ACCOUNT_B} — jobs: at-once`), out.text);
  assert.ok(lines.includes(`owner/mac-d/codex — friend — ${codeOf(D)} — account ${ACCOUNT.get(D)} — jobs: ask`), out.text);
  const others = lines.filter((l) => !l.includes(' — friend — '));
  assert.equal(others.length, 2, out.text);
  for (const line of others) assert.ok(!line.includes('jobs:'), `no jobs on a line that is not a friend: ${line}`);
});

test('list: the jobs part stands before the mark of the same address', T, async (t) => {
  const { store, tools } = home(t);
  const SAME = 'owner/mac-s/codex';
  const P1 = peer(0x59, SAME);
  const P2 = peer(0x5a, SAME);
  befriendOn(store, A, P1);
  await tools.friends({ action: 'jobs', address: SAME, start: 'at-once' });
  befriendOn(store, A, P2);
  const out = await tools.friends({ action: 'list' });
  const lines = out.text.split('\n');
  assert.ok(lines.includes(`${SAME} — friend — ${codeOf(P1)} — account ${ACCOUNT.get(P1)} — jobs: at-once — same address as another friend`), out.text);
  assert.ok(lines.includes(`${SAME} — friend — ${codeOf(P2)} — account ${ACCOUNT.get(P2)} — jobs: ask — same address as another friend`), out.text);
});

// ============================================================ connect without a home, and the actions

test('connect without a home folder given to createTools is not available here', T, async (t) => {
  const { store, tools } = home(t);
  befriendOn(store, A, B);
  const before = friendsTable(store);
  assert.deepEqual(await tools.friends({ action: 'connect' }), { status: 'refused', text: 'connect is not available here' });
  assert.deepEqual(friendsTable(store), before);
});

// Updated 2026-12-31 for the approved free-chat-name spec: friends adds action `free`.
test('another action is refused, naming the eight', T, async (t) => {
  const { tools } = home(t);
  for (const action of ['allow', 'JOBS', 'Connect', 'job', '', 3]) {
    assert.deepEqual(await tools.friends({ action, address: ADDRESS_B, start: 'at-once' }), {
      status: 'refused',
      text: 'action must be list, add, remove, confirm, jobs, connect, mailboxes or free',
    });
  }
});
