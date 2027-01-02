// In Orca, the page-only tools of the choice, choice_state and choice_press,
// answer only where a page of the choice can call them: in a chat whose agent
// Orca names as Claude (`claude`) or Codex (`codex`) (2027-01-02).
//
// Why: Orca 1.4.330 draws the page of an MCP App, and passes the page's tool
// calls on to the tool server, only in Claude and Codex chats. In an
// Antigravity chat it draws no page, and Antigravity offers the two page-only
// tools to the model as ordinary tools (live check of 2027-01-02). There, no
// call of them can come from a page: a choice_press would be the model
// pressing, recorded as a press of the user. So the Orca tool server
// (plugins/orca/bin/server.js, startOrcaToolServer) refuses both tools when
// `orca worktree ps --json` gives the calling chat (ORCA_AGENT_SESSION_ID) a
// clear agent type (exactly one agent row with that id, with a non-empty
// string agentType) that is neither `claude` nor `codex`: an allow-list, so
// an unknown type is refused too. Where Orca gives no clear type (no id, an
// id that is no UUID, a failed or odd listing, no row or two rows, no usable
// agentType), both tools work as before, so that a press on the page in a
// Claude or Codex chat does not break when the listing fails (a failed lookup
// in an Antigravity chat is a rare known limit, decided 2027-01-02).
// A refusal changes nothing: the job still waits, no report is written, the
// sender's setting for jobs stays, and nothing is queued to be sent. tools/list
// stays as it is in every chat. The check gives the chat no identity: it never
// asks `orca bot chats`, so no mailbox is made by it.
// show_choice stays listed in every chat, but since 2027-01-02 it shows no
// choice in such a chat: the maintainer decided that a chat whose agent Orca
// draws no page for counts as an app that does not draw the choice, so
// show_choice there answers `no choice: ...` and tells the agent to ask in
// words (the full checks, and those of inbox, are in
// choice-words-by-agent.test.js).
//
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The choice in the chat that got a job" (a press does what
// the user's word does, and the user may answer in words instead), "A press is
// checked against the record", "The buttons are a convenience, not a lock" (no
// text of Heyfleet calls the choice a lock or a protection).
//
// The home is a real setup with fake gcloud and Pub/Sub, and the jobs wait for
// the user there before the tool server starts (test/plugins/choice-home.js).
// The orca seam is the stand-in of helpers.js (fakeOrca), which records each
// call; its rows carry Orca's own field agentType, as seen on 2027-01-02.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { SKIP } from '../../core/helpers/setup-fakes.js';
import { CHOICE_TOOL_NAMES } from '../../core/helpers/choice-page.js';
import { textOf, jobHome, waitingJobs, jobRow, reportsOf } from '../choice-home.js';
import {
  KQ_ID, HOME_S, OWN_S, OWN2_S, WORKER_S, PROJECT_S, UNKNOWN_S,
  makeBotFolder, psOf, chatsOf, botHome, fakeOrca,
} from './helpers.js';

const T = { timeout: 90_000, skip: SKIP };

// ------------------------------------------------------------ the world

// An agent row of `orca worktree ps --json` in Orca 1.4.330 (2027-01-02):
// parentPaneKey is null for a bot's own chat and a string for a worker.
const agentRow = (id, agentType, { worker = false } = {}) => ({
  orcaSessionId: id,
  parentPaneKey: worker ? `structured-agent-session-${id.slice(-4)}` : null,
  agentType,
  status: worker ? 'busy' : 'idle',
});

// A set-up home of Orca with Claude Code as its friend (set to ask), the
// jobs of `bodies` from Claude Code waiting for the user there, and the Orca
// bot kq (its folder with bot.json).
async function jobsWorld(t, bodies = ['job one', 'job two', 'job three']) {
  const h = await jobHome(t, 'orca', 'claude-code');
  const { ids } = await waitingJobs(h, 'orca', 'claude-code', bodies);
  const kq = makeBotFolder(h.home, 'kq', KQ_ID);
  return { h, ids, kq, sender: h.me('claude-code').address };
}

// kq's bot home worktree with `agents`, as Orca lists it.
const kqHome = (w, agents) => botHome(w.kq.path, 'kq', agents);
// A project worktree (no bot home) with `agents`.
const projectTree = (w, agents) => ({ path: path.join(w.h.home, 'work', 'shop'), repo: 'shop', branch: 'main', agents });

// An Orca tool server on the world's home, for the chat `env` names, over the
// orca stand-in whose `orca worktree ps` answers `ps`. kq's chats answer is
// there too, so a check that asked `orca bot chats` would find kq's Home Chat.
async function orcaServer(t, w, { env, ps }) {
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }, { id: OWN2_S, home: false }]);
  const fake = fakeOrca({ ps, chats: { [KQ_ID]: kqChats, kq: kqChats } });
  const { input, output } = mcpStreams();
  // No reply timer: a reply still missing when the output ends is an error,
  // and the process limit catches a stall (no clock decides a result).
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startOrcaToolServer({ home: w.h.home, env, orca: fake.orca, input, output, submitTimeoutMs: 300 });
  t.after(async () => {
    client.end();
    await server.closed;
  });
  await client.initialize();
  return { fake, client };
}

// The chat of the session id `id`, in a listing where kq's bot home holds it
// as `agentType` with a Claude and a Codex chat beside it, so that only the
// row of the caller's own id can decide.
const ownChatListing = (w, id, agentType, { worker = false } = {}) => psOf([
  kqHome(w, [
    agentRow(id, agentType, { worker }),
    agentRow(OWN_S === id ? OWN2_S : OWN_S, 'claude'),
    agentRow(WORKER_S === id ? OWN2_S : WORKER_S, 'codex', { worker: true }),
  ]),
]);

// ------------------------------------------------------------ the checks

const chatsCalls = (calls) => calls.map((c) => c.filter((x) => x !== '--json')).filter((c) => c[0] === 'bot' && c[1] === 'chats');

// tools/call through the server; the call asks Orca for no chats list.
async function callTool(s, name, args) {
  const from = s.fake.calls.length;
  const result = await s.client.call(name, args);
  assert.deepEqual(chatsCalls(s.fake.calls.slice(from)), [], `${name}: no call of orca bot chats (calls: ${JSON.stringify(s.fake.calls.slice(from))})`);
  return result;
}

// What a refused call may not change in the Orca store: the jobs and reports,
// the friends and their setting for jobs, the outbox, and the chats with
// their mailboxes.
const keptRows = (w) => {
  const d = w.h.dump('orca');
  return { messages: d.messages, friends: d.friends, outbox: d.outbox, chats: d.chats };
};

function assertRefused(result, what) {
  const text = textOf(result);
  assert.equal(result.isError, true, `${what}: a refusal is an error result: ${text}`);
  assert.ok(text.startsWith('refused: '), `${what}: the text starts with "refused: ": ${text}`);
  assert.match(text, /\bin words\b/i, `${what}: it tells the agent to ask the user in words: ${text}`);
  assert.doesNotMatch(text, /\block|\bprotect/i, `${what}: it calls the choice no lock and no protection: ${text}`);
  assert.equal(result.structuredContent, undefined, `${what}: no structuredContent`);
}

function assertWaits(w, id, what) {
  const row = jobRow(w.h, 'orca', id);
  assert.deepEqual([row.start, row.start_at, row.ended], [null, null, null], `${what}: the job still waits`);
}

// The sender's setting for jobs, as the friends list of Orca's own tools gives it.
async function jobsSetting(w) {
  const listed = await w.h.tools('orca', { mailroom: false }).friends({ action: 'list' });
  const friend = listed.friends.find((f) => f.address === w.sender);
  assert.ok(friend, `set-up: the sender is a friend: ${listed.text}`);
  return friend.jobs;
}

// Each of the two page-only tools is refused, and nothing changes.
async function assertBothRefused(w, s, id, what) {
  const before = keptRows(w);
  assertRefused(await callTool(s, 'choice_state', { id }), `${what}: choice_state`);
  assertRefused(await callTool(s, 'choice_press', { id, choice: 'start' }), `${what}: choice_press start`);
  assert.deepEqual(keptRows(w), before, `${what}: nothing changed in the store`);
  assertWaits(w, id, what);
  assert.deepEqual(reportsOf(w.h, 'orca'), [], `${what}: no report`);
}

// Both page-only tools work as before: the state of a waiting job, and a
// Start that is recorded as a press, with one report for the chat that got
// the job; no mailbox is made.
async function assertBothWork(w, s, id, what) {
  const chatsBefore = w.h.dump('orca').chats;
  const state = await callTool(s, 'choice_state', { id });
  assert.notEqual(state.isError, true, `${what}: choice_state: ${textOf(state)}`);
  assert.equal(state.structuredContent?.state, 'waits', `${what}: choice_state gives the state of the waiting job: ${textOf(state)}`);
  assert.equal(state.structuredContent.id, id, what);
  assert.equal(state.content[0].text, JSON.stringify(state.structuredContent), `${what}: the text is the JSON of the state`);

  const press = await callTool(s, 'choice_press', { id, choice: 'start' });
  assert.notEqual(press.isError, true, `${what}: choice_press: ${textOf(press)}`);
  assert.deepEqual([press.structuredContent?.state, press.structuredContent?.start], ['started', 'press'], `${what}: ${textOf(press)}`);
  const row = jobRow(w.h, 'orca', id);
  assert.equal(row.start, 'press', `${what}: the start is recorded as a press`);
  assert.equal(typeof row.start_at, 'number', `${what}: with its time`);
  const reports = reportsOf(w.h, 'orca');
  assert.equal(reports.length, 1, `${what}: one report`);
  assert.deepEqual([reports[0].state, reports[0].to_bot, reports[0].to_chat], ['unread', row.to_bot, row.to_chat], what);
  assert.deepEqual(w.h.dump('orca').chats, chatsBefore, `${what}: no mailbox is made`);
}

// ------------------------------------------------------------ an Antigravity chat: refused

test('an Antigravity chat (a bot\'s Home Chat): choice_press with start, do-not and always is refused each time, the record is unchanged, the friend stays ask, and the job can still be started from a Claude chat\'s page', T, async (t) => {
  const w = await jobsWorld(t);
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  assert.equal(await jobsSetting(w), 'ask', 'set-up: the sender asks first');

  for (const [i, choice] of ['start', 'do-not', 'always'].entries()) {
    const id = w.ids[i];
    const before = keptRows(w);
    assertRefused(await callTool(s, 'choice_press', { id, choice }), `choice_press ${choice}`);
    assert.deepEqual(keptRows(w), before, `choice_press ${choice}: nothing changed in the store (nothing queued, no report, no setting)`);
    for (const waiting of w.ids) assertWaits(w, waiting, `after choice_press ${choice}`);
    assert.deepEqual(reportsOf(w.h, 'orca'), [], `after choice_press ${choice}: no report`);
    assert.equal(await jobsSetting(w), 'ask', `after choice_press ${choice}: the sender still asks first`);
  }

  // A refused press left the job to the user: the page in a Claude chat can start it.
  const claude = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: OWN_S }, ps: psOf([kqHome(w, [agentRow(OWN_S, 'claude'), agentRow(HOME_S, 'antigravity')])]) });
  await assertBothWork(w, claude, w.ids[0], 'the Claude chat after the refusals');
});

test('an Antigravity chat (a bot\'s Home Chat): choice_state is refused and changes nothing', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  const before = keptRows(w);
  assertRefused(await callTool(s, 'choice_state', { id: w.ids[0] }), 'choice_state');
  assert.deepEqual(keptRows(w), before, 'nothing changed in the store');
  assertWaits(w, w.ids[0], 'choice_state');
});

test('an agent type that is neither claude nor codex (gemini) is refused too: the check is an allow-list', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'gemini') });
  await assertBothRefused(w, s, w.ids[0], 'a gemini chat');
  assert.equal(await jobsSetting(w), 'ask', 'the sender still asks first');
});

test('an Antigravity worker of the bot (parentPaneKey set) is refused too', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: WORKER_S }, ps: ownChatListing(w, WORKER_S, 'antigravity', { worker: true }) });
  await assertBothRefused(w, s, w.ids[0], 'an Antigravity worker');
});

test('an Antigravity chat in a project worktree (no bot home) is refused too', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const ps = psOf([
    kqHome(w, [agentRow(HOME_S, 'claude')]),
    projectTree(w, [agentRow(PROJECT_S, 'antigravity'), agentRow(OWN2_S, 'codex')]),
  ]);
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: PROJECT_S }, ps });
  await assertBothRefused(w, s, w.ids[0], 'an Antigravity chat in a project worktree');
});

// ------------------------------------------------------------ a Claude or Codex chat: as before

for (const [agentType, where, id, opts] of [
  ['claude', 'a bot\'s Home Chat', HOME_S, {}],
  ['codex', 'a bot\'s Home Chat', HOME_S, {}],
  ['claude', 'a worker of the bot', WORKER_S, { worker: true }],
  ['codex', 'a worker of the bot', WORKER_S, { worker: true }],
]) {
  test(`a ${agentType} chat (${where}), with an Antigravity chat beside it: choice_state gives the state and choice_press records Start as a press`, T, async (t) => {
    const w = await jobsWorld(t, ['job one']);
    const ps = psOf([kqHome(w, [agentRow(id, agentType, opts), agentRow(OWN2_S, 'antigravity')])]);
    const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: id }, ps });
    await assertBothWork(w, s, w.ids[0], `a ${agentType} chat`);
  });
}

test('a claude chat: Do not and Always through the page work as before', T, async (t) => {
  const w = await jobsWorld(t, ['do not', 'always']);
  const [no, always] = w.ids;
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'claude') });

  const refused = await callTool(s, 'choice_press', { id: no, choice: 'do-not' });
  assert.notEqual(refused.isError, true, textOf(refused));
  assert.deepEqual([refused.structuredContent?.state, refused.structuredContent?.ended], ['ended', 'refused'], textOf(refused));
  const row = jobRow(w.h, 'orca', no);
  assert.deepEqual([row.ended, row.start], ['refused', 'none'], 'Do not ends the job as refused, with no start');
  const ends = w.h.outbox('orca').filter((r) => r.kind === 'end').map((r) => JSON.parse(r.payload));
  assert.equal(ends.length, 1, 'one end is queued for the sender');
  assert.equal(ends[0].notice, no);

  const started = await callTool(s, 'choice_press', { id: always, choice: 'always' });
  assert.notEqual(started.isError, true, textOf(started));
  assert.deepEqual([started.structuredContent?.state, started.structuredContent?.start], ['started', 'press'], textOf(started));
  assert.equal(await jobsSetting(w), 'at-once', 'Always sets the sender to start at once');
  assert.equal(reportsOf(w.h, 'orca').length, 1, 'one report for Always');
});

// ------------------------------------------------------------ no clear agent type: as before

// Each case: the env of the server, and Orca's answer to worktree ps. In each
// listing an Antigravity row stands where a check that is not strict about
// "clear" would find one, so only a strict check lets the tools work.
const NO_CLEAR_TYPE = [
  ['no ORCA_AGENT_SESSION_ID', () => ({}), (w) => ownChatListing(w, HOME_S, 'antigravity')],
  ['an empty ORCA_AGENT_SESSION_ID', () => ({ ORCA_AGENT_SESSION_ID: '' }), (w) => psOf([kqHome(w, [agentRow('', 'antigravity'), agentRow(HOME_S, 'antigravity')])])],
  ['an ORCA_AGENT_SESSION_ID that is no UUID', () => ({ ORCA_AGENT_SESSION_ID: 'chat-one' }), (w) => psOf([kqHome(w, [agentRow('chat-one', 'antigravity')])])],
  ['orca worktree ps answers ok: false', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => ({ ok: false, error: { code: 'not_running', message: 'Orca is not running' } })],
  ['orca worktree ps rejects', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => new Error('orca: no answer')],
  ['orca worktree ps answers ok: true with no worktrees', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => ({ ok: true, result: {} })],
  ['the chat is not in the listing', () => ({ ORCA_AGENT_SESSION_ID: UNKNOWN_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 'antigravity'), agentRow(OWN_S, 'antigravity')])])],
  ['the chat is listed twice', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 'antigravity')]), projectTree(w, [agentRow(HOME_S, 'antigravity')])])],
  ['the row has no agentType (only a field named agent)', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [{ orcaSessionId: HOME_S, parentPaneKey: null, agent: 'antigravity', status: 'idle' }])])],
  ['the row\'s agentType is null', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, null)])])],
  ['the row\'s agentType is a number', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 7)])])],
  ['the row\'s agentType is a list', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, ['antigravity'])])])],
  ['the row\'s agentType is empty', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, '')])])],
];

for (const [what, env, ps] of NO_CLEAR_TYPE) {
  test(`no clear agent type (${what}): choice_state gives the state and choice_press records Start as a press, as before`, T, async (t) => {
    const w = await jobsWorld(t, ['job one']);
    const s = await orcaServer(t, w, { env: env(), ps: ps(w) });
    await assertBothWork(w, s, w.ids[0], what);
  });
}

// ------------------------------------------------------------ unchanged by the check

test('tools/list is the same in an Antigravity, a gemini and a Claude chat and with no chat id: the three tools of the choice, the two page-only ones for the page alone', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const lists = {};
  for (const [name, env, ps] of [
    ['antigravity', { ORCA_AGENT_SESSION_ID: HOME_S }, ownChatListing(w, HOME_S, 'antigravity')],
    ['gemini', { ORCA_AGENT_SESSION_ID: HOME_S }, ownChatListing(w, HOME_S, 'gemini')],
    ['claude', { ORCA_AGENT_SESSION_ID: HOME_S }, ownChatListing(w, HOME_S, 'claude')],
    ['no chat id', {}, ownChatListing(w, HOME_S, 'antigravity')],
  ]) {
    const s = await orcaServer(t, w, { env, ps });
    const listed = await s.client.request('tools/list');
    assert.equal(listed.error, undefined, `${name}: ${JSON.stringify(listed.error)}`);
    lists[name] = listed.result.tools;
    const byName = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool]));
    for (const tool of CHOICE_TOOL_NAMES) assert.ok(byName[tool], `${name}: ${tool} is listed`);
    assert.deepEqual(byName.choice_state._meta?.ui?.visibility, ['app'], `${name}: choice_state is for the page alone`);
    assert.deepEqual(byName.choice_press._meta?.ui?.visibility, ['app'], `${name}: choice_press is for the page alone`);
  }
  assert.deepEqual(lists.antigravity, lists.claude, 'the same list in an Antigravity chat as in a Claude chat');
  assert.deepEqual(lists.gemini, lists.claude, 'the same list in a gemini chat as in a Claude chat');
  assert.deepEqual(lists['no chat id'], lists.claude, 'the same list with no chat id');
});

// Changed on 2027-01-02, from "show_choice in an Antigravity chat is not
// refused: it answers as in a Claude chat": the maintainer decided that such a
// chat asks in words, so show_choice there shows no choice.
test('show_choice in an Antigravity chat shows no choice: it answers no choice and to ask in words, while a Claude chat beside it shows the choice', T, async (t) => {
  const w = await jobsWorld(t, ['the same job', 'the same job']);
  const [here, there] = w.ids;
  const agy = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  const claude = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: OWN_S }, ps: psOf([kqHome(w, [agentRow(OWN_S, 'claude')])]) });

  const shown = await callTool(agy, 'show_choice', { id: here });
  const text = textOf(shown);
  assert.equal(shown.isError, true, `show_choice shows no choice: ${text}`);
  assert.ok(text.startsWith('no choice: '), `the text starts with "no choice: ": ${text}`);
  assert.match(text, /\bin words\b/i, `it tells the agent to ask the user in words: ${text}`);
  assert.doesNotMatch(text, /\bbelow\b/i, `it points to no choice below the call: ${text}`);
  assert.doesNotMatch(text, /\block|\bprotect/i, `it calls the choice no lock and no protection: ${text}`);
  assert.deepEqual(shown.structuredContent, { id: here }, text);
  const inClaude = await callTool(claude, 'show_choice', { id: there });
  assert.notEqual(inClaude.isError, true, textOf(inClaude));
  assert.match(textOf(inClaude), /\bshown to your user below this call\b/, `the Claude chat shows the choice: ${textOf(inClaude)}`);
  assertWaits(w, here, 'after show_choice');
});

test('the check of the agent asks Orca for no chats list and makes no mailbox, for a refused and for an allowed call in a bot\'s Home Chat', T, async (t) => {
  const w = await jobsWorld(t, ['job one']);
  const chatsBefore = w.h.dump('orca').chats;
  const agy = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  assertRefused(await agy.client.call('choice_state', { id: w.ids[0] }), 'choice_state in the Antigravity Home Chat');
  assertRefused(await agy.client.call('choice_press', { id: w.ids[0], choice: 'start' }), 'choice_press in the Antigravity Home Chat');
  assert.deepEqual(chatsCalls(agy.fake.calls), [], `refused: no orca bot chats (calls: ${JSON.stringify(agy.fake.calls)})`);
  assert.deepEqual(w.h.dump('orca').chats, chatsBefore, 'refused: no mailbox is made');

  const claude = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'claude') });
  assert.equal((await claude.client.call('choice_state', { id: w.ids[0] })).structuredContent?.state, 'waits');
  const press = await claude.client.call('choice_press', { id: w.ids[0], choice: 'start' });
  assert.equal(press.structuredContent?.start, 'press', textOf(press));
  assert.deepEqual(chatsCalls(claude.fake.calls), [], `allowed: no orca bot chats (calls: ${JSON.stringify(claude.fake.calls)})`);
  assert.deepEqual(w.h.dump('orca').chats, chatsBefore, 'allowed: no mailbox is made');
});
