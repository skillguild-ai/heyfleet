// In Orca, a chat whose agent Orca names as another than Claude Code
// (`claude`) or Codex (`codex`), such as Antigravity, counts as an app that
// does not draw the choice (2027-01-02: the maintainer decided that such a
// chat asks in words). For a job that waits for the user there:
// - inbox gives the words line of an app that does not draw the choice: ask
//   the user in words whether to start, with at most one line that jobs from
//   this friend can be set to start at once in the panel; a yes in words is
//   recorded with inbox and start. It names no show_choice and points to no
//   choice below the call.
// - show_choice shows no choice: it answers `no choice: ...` as an error
//   result, with the job's id, says that no choice is drawn in this chat and
//   tells the agent to ask in words (and how a yes or a no is recorded). It
//   changes nothing: the job still waits, no report, the sender's setting
//   stays, nothing is queued.
// - the user's yes in words (inbox with start) starts the job, and a no (send
//   with ends, outcome refused) ends it, as in every app.
// Other Orca chats (agent `claude` or `codex`), and a chat whose agent Orca
// does not clearly name, keep the choice: inbox names show_choice with Orca's
// visible-line words, and show_choice shows the choice below the call.
// For a job that does not wait, show_choice keeps today's answers in every
// chat. The check is an allow-list: any other agent type asks in words too.
//
// Written from the requirement and the public interface, not from the code:
// the change orca-asks-in-words-without-a-page (spec chat-views "An Orca chat
// whose agent Orca draws no page for asks in words", and "Where each app shows
// the choice and the panel": the answers of inbox in an app that does not draw
// the choice; design.md of the change, decisions 3 to 5). The words line is
// the one that test/core/helpers/answers.js spells out (JOB_WAITS_TOLD,
// JOB_WAITS), and inbox's answer in such a chat is also compared with the
// answer of an Orca tool server whose switch of the choice is off (choice:
// false), the spec's own "an app that does not draw the choice".
//
// The home is a real setup with fake gcloud and Pub/Sub
// (test/plugins/choice-home.js). The jobs come from Claude Code, whose setting
// in Orca is ask. Where a test reads a job with inbox through the Orca tool
// server, the job goes to kq (its Home Chat) or kq/desk (an own chat) and is
// stored unread, so that the server's inbox gives its first read; where only
// show_choice is called, the jobs are read before the server starts
// (waitingJobs). The orca seam is the stand-in of helpers.js (fakeOrca),
// whose rows carry Orca's own field agentType, as seen on 2027-01-02. No clock
// decides a result: the MCP client waits with no timer, and the process limit
// catches a stall.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { SKIP } from '../../core/helpers/setup-fakes.js';
import { LAST, JOB_WAITS_TOLD, JOB_WAITS, CLOSE_STARTED, closeWaits } from '../../core/helpers/answers.js';
import { textOf, jobHome, waitingJobs, jobRow, reportsOf } from '../choice-home.js';
import {
  KQ_ID, HOME_S, OWN_S, OWN2_S, WORKER_S, PROJECT_S, UNKNOWN_S,
  makeBotFolder, psOf, chatsOf, botHome, fakeOrca,
} from './helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const BODY = 'run the tests and send me the result';
// An id of no message in the store.
const UNKNOWN_ID = 'f'.repeat(32);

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
// Orca bot kq (its folder with bot.json), and for each [to, body, { job }]
// of `sends` a message from Claude Code to `<Orca's address>/<to>` (a job
// unless job is false). All are sent at the same time and stored in Orca
// unread: the chat of kq that the routing gives one reads it first through
// the Orca tool server.
async function unreadWorld(t, sends) {
  const h = await jobHome(t, 'orca', 'claude-code');
  const kq = makeBotFolder(h.home, 'kq', KQ_ID);
  const here = h.me('orca').address;
  const sender = h.me('claude-code').address;
  const from = h.tools('claude-code');
  h.tick();
  const ids = [];
  for (const [to, body, { job = true } = {}] of sends) {
    const sent = await from.send({ from: 'alpha', reply_to: `${sender}/alpha`, to: `${here}/${to}`, body, job });
    assert.equal(sent.status, 'published', `set-up: Claude Code sends to ${here}/${to}: ${sent.text}`);
    ids.push(sent.messageId);
  }
  const results = await h.deliver('orca');
  const stored = results.filter((r) => r.kind === 'notice' && r.result === 'stored');
  assert.equal(stored.length, sends.length, `set-up: Orca stores each: ${JSON.stringify(results)}`);
  return { h, kq, ids, sender };
}

// A set-up home as above, with the jobs of `bodies` from Claude Code waiting
// for the user: read by a chat before the tool server starts.
async function readWorld(t, bodies = ['job one']) {
  const h = await jobHome(t, 'orca', 'claude-code');
  const { ids } = await waitingJobs(h, 'orca', 'claude-code', bodies);
  const kq = makeBotFolder(h.home, 'kq', KQ_ID);
  return { h, ids, kq, sender: h.me('claude-code').address };
}

// kq's bot home worktree with `agents`, as Orca lists it.
const kqHome = (w, agents) => botHome(w.kq.path, 'kq', agents);
// A project worktree (no bot home) with `agents`.
const projectTree = (w, agents) => ({ path: path.join(w.h.home, 'work', 'shop'), repo: 'shop', branch: 'main', agents });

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

// An Orca tool server on the world's home, for the chat `env` names, over the
// orca stand-in whose `orca worktree ps` answers `ps`; kq's chats answer
// marks HOME_S as its Home Chat and OWN_S and OWN2_S as own chats. `choice`
// is passed only when given (undefined: Orca's own switch, which is on).
async function orcaServer(t, w, { env, ps, choice }) {
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }, { id: OWN2_S, home: false }]);
  const fake = fakeOrca({ ps, chats: { [KQ_ID]: kqChats, kq: kqChats } });
  const { input, output } = mcpStreams();
  // No reply timer: a reply still missing when the output ends is an error,
  // and the process limit catches a stall (no clock decides a result).
  const client = mcpClient(input, output, { timeoutMs: null });
  const extra = choice === undefined ? {} : { choice };
  const server = await startOrcaToolServer({ home: w.h.home, env, orca: fake.orca, input, output, submitTimeoutMs: 300, ...extra });
  t.after(async () => {
    client.end();
    await server.closed;
  });
  await client.initialize();
  return { fake, client };
}

// ------------------------------------------------------------ the checks

const chatsCalls = (calls) => calls.map((c) => c.filter((x) => x !== '--json')).filter((c) => c[0] === 'bot' && c[1] === 'chats');

// show_choice through the server: it asks Orca for no chats list (it gives
// the chat no identity; design decision 2 of the change).
async function showChoice(s, id) {
  const from = s.fake.calls.length;
  const result = await s.client.call('show_choice', { id });
  assert.deepEqual(chatsCalls(s.fake.calls.slice(from)), [], `show_choice: no call of orca bot chats (calls: ${JSON.stringify(s.fake.calls.slice(from))})`);
  return result;
}

// inbox through the server, as the answer's text; a set-up read must succeed.
async function inboxText(s, args, what) {
  const result = await s.client.call('inbox', args);
  assert.notEqual(result.isError, true, `${what}: inbox answers: ${textOf(result)}`);
  return textOf(result);
}

// Heyfleet's lines above the text of the sender (up to the line that says
// that the text of the sender is below, which is left out).
function headOf(text) {
  const at = text.indexOf(`\n${LAST}\n`);
  assert.ok(at > 0, `the line above the text of the sender: ${text.slice(0, 1500)}`);
  return text.slice(0, at);
}

const waitsLineOf = (text) => text.split('\n').find((line) => /^Job waits for your user\b/.test(line));

// The answer of inbox for a job that waits, in a chat that draws no choice:
// the words line of an app that does not draw the choice, never a choice
// below the call. `first`: the first read, which tells that the sender is told.
function assertAsksInWords(text, { id, first, what }) {
  const head = headOf(text);
  assert.ok(head.split('\n')[0].startsWith(`[heyfleet notice — job ${id}, `), `${what}: the answer is the job: ${head.split('\n')[0]}`);
  assert.ok(text.includes(BODY), `${what}: the sender's text is there: ${text}`);
  const waits = waitsLineOf(text);
  assert.ok(waits, `${what}: the line of a job that waits: ${head}`);
  assert.doesNotMatch(text, /\bshow_choice\b/, `${what}: names no show_choice: ${text}`);
  assert.doesNotMatch(head, /\bbelow\b/i, `${what}: Heyfleet's lines point to nothing below the call: ${head}`);
  assert.match(waits, /\bdo not start it\b/i, `${what}: still says not to start the job: ${waits}`);
  assert.match(waits, /\bask\b[^.]*\bin words\b[^.]*\bwhether to start\b/i, `${what}: asks the user in words whether to start: ${waits}`);
  const oneLine = waits.split(/(?<=[.!?])\s+/).find((sentence) => /\bone line\b/i.test(sentence));
  assert.ok(oneLine, `${what}: at most one line on the panel: ${waits}`);
  assert.match(oneLine, /\bpanel\b/i, `${what}: that line is on the panel: ${oneLine}`);
  assert.match(oneLine, /\bjobs from this friend\b[^.]*\bstart at once\b/i, `${what}: that jobs from this friend can be set to start at once: ${oneLine}`);
  assert.match(waits, /\byes in words\b.*\binbox\b.*\bstart\b/i, `${what}: a yes in words is recorded with inbox and start: ${waits}`);
  // The words line of every app (design decision 5 of the change), as the
  // helpers spell it out.
  assert.equal(waits, first ? JOB_WAITS_TOLD : JOB_WAITS, `${what}: the words line of an app that does not draw the choice`);
  assert.equal(text.split('\n').at(-1), closeWaits(id), `${what}: the closing line stays last`);
}

// A sentence that says that no choice is drawn or shown in this chat: a word
// of drawing or showing, "this chat" or "here", and a negation, together.
const saysNotDrawnHere = (text) =>
  text
    .split(/(?<=[.!?;])\s+/)
    .some((s) => /\b(?:draws?|drawn|drawing|shows?|shown|showing)\b/i.test(s) && /\b(?:this chat|here)\b/i.test(s) && /\b(?:no|not|never|cannot|can't|nothing)\b/i.test(s));

// show_choice in a chat that draws no choice, for a job that waits.
function assertNoChoiceShown(result, { id, what }) {
  const text = textOf(result);
  assert.equal(result.isError, true, `${what}: an error result: ${text}`);
  assert.ok(text.startsWith('no choice: '), `${what}: the text starts with "no choice: ": ${text}`);
  assert.ok(saysNotDrawnHere(text), `${what}: says that no choice is drawn or shown in this chat: ${text}`);
  assert.match(text, /\bask\b[^.]*\bin words\b/i, `${what}: tells the agent to ask the user in words: ${text}`);
  // How a yes or a no is recorded (design decision 4 of the change).
  assert.match(text, /\binbox\b[^.;]*\bstart\b/i, `${what}: a yes is recorded with inbox and start: ${text}`);
  assert.match(text, /\brefused\b/i, `${what}: a no ends the job as refused: ${text}`);
  assert.doesNotMatch(text, /\bbelow\b/i, `${what}: points to no choice below the call: ${text}`);
  assert.doesNotMatch(text, /\bshown to your user\b/i, `${what}: says of no choice that it is shown: ${text}`);
  // Spec chat-views "The buttons are a convenience, not a lock".
  assert.doesNotMatch(text, /\block|\bprotect/i, `${what}: calls the choice no lock and no protection: ${text}`);
  assert.deepEqual(result.structuredContent, { id }, `${what}: structuredContent is the job's id: ${text}`);
  assert.equal(result._meta?.['openai/widgetSessionId'], undefined, `${what}: no page session: ${JSON.stringify(result._meta)}`);
}

// inbox for a job that waits, in a chat that keeps the choice: today's line of
// Orca, which names show_choice and asks for a visible last line.
function assertNamesShowChoice(text, { id, what }) {
  const waits = waitsLineOf(text);
  assert.ok(waits, `${what}: the line of a job that waits: ${text.slice(0, 1500)}`);
  assert.match(waits, /\bshow_choice\b[^.]*\bthis id\b/, `${what}: names show_choice with this id: ${waits}`);
  assert.match(waits, /\bvisible line\b/, `${what}: Orca's line keeps the visible line: ${waits}`);
  assert.match(waits, /NO_REPLY/, `${what}: Orca's line keeps NO_REPLY: ${waits}`);
  assert.match(waits, /\byes in words\b.*\binbox\b.*\bstart\b/i, `${what}: a yes in words stays the way out: ${waits}`);
  assert.equal(text.split('\n').at(-1), closeWaits(id), `${what}: the closing line stays last`);
}

// show_choice in a chat that keeps the choice: shown below the call, as today.
function assertChoiceShown(result, { id, what }) {
  const text = textOf(result);
  assert.notEqual(result.isError, true, `${what}: no error: ${text}`);
  assert.match(text, /\bshown to your user below this call\b/, `${what}: the choice is shown below this call: ${text}`);
  assert.ok(text.includes(id), `${what}: the answer names the job: ${text}`);
  assert.deepEqual(result.structuredContent, { id }, `${what}: ${text}`);
  assert.equal(result._meta?.['openai/widgetSessionId'], `choice:${id}`, `${what}: the page session of the job: ${JSON.stringify(result._meta)}`);
}

// What a call that shows no choice may not change in the Orca store: the jobs
// and reports, the friends and their setting for jobs, the outbox, and the
// chats with their mailboxes.
const keptRows = (w) => {
  const d = w.h.dump('orca');
  return { messages: d.messages, friends: d.friends, outbox: d.outbox, chats: d.chats };
};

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

// ------------------------------------------------------------ an Antigravity chat: words

// Criterion 1 (spec: "An Orca chat that runs Antigravity", inbox): expected red
// until inbox in such a chat gives the words line.
test('an Antigravity chat (a bot\'s Home Chat): inbox gives a job that waits the words line, at the first read and read again by id, the same text as an Orca tool server with the choice off', T, async (t) => {
  // J goes to kq (its Home Chat); its twin K, with the same text, sender and
  // time, goes to kq/desk (an own chat of kq), which a server with the choice
  // off reads: the same record state, so the same text but for the id.
  const w = await unreadWorld(t, [['kq', BODY], ['kq/desk', BODY]]);
  const [J, K] = w.ids;
  const ps = ownChatListing(w, HOME_S, 'antigravity'); // OWN_S is a Claude chat there
  const agy = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps });
  const off = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: OWN_S }, ps, choice: false });
  const named = await off.client.call('whoami', { name: 'kq', chat: 'desk' });
  assert.notEqual(named.isError, true, `set-up: the own chat takes kq/desk: ${textOf(named)}`);

  const agyFirst = await inboxText(agy, { id: J }, 'first read');
  const offFirst = await inboxText(off, { id: K }, 'set-up, choice off, first read');
  const agyAgain = await inboxText(agy, { id: J }, 'read again');
  const offAgain = await inboxText(off, { id: K }, 'set-up, choice off, read again');

  assertAsksInWords(agyFirst, { id: J, first: true, what: 'first read' });
  assertAsksInWords(agyAgain, { id: J, first: false, what: 'read again' });
  assert.equal(agyFirst.replaceAll(J, '<id>'), offFirst.replaceAll(K, '<id>'), 'first read: the answer of an app that does not draw the choice');
  assert.equal(agyAgain.replaceAll(J, '<id>'), offAgain.replaceAll(K, '<id>'), 'read again: the answer of an app that does not draw the choice');
  assertWaits(w, J, 'after the reads');
});

// Criterion 2 (spec: "An Orca chat that runs Antigravity", show_choice): expected
// red until show_choice in such a chat shows no choice.
test('an Antigravity chat (a bot\'s Home Chat): show_choice for a job that waits shows no choice, says so and to ask in words, and changes nothing', T, async (t) => {
  const w = await unreadWorld(t, [['kq', BODY]]);
  const [id] = w.ids;
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  await inboxText(s, { id }, 'set-up: the chat reads the job');
  assert.equal(await jobsSetting(w), 'ask', 'set-up: the sender asks first');
  assertWaits(w, id, 'set-up');

  const before = keptRows(w);
  const shown = await showChoice(s, id);
  assertNoChoiceShown(shown, { id, what: 'show_choice' });
  assert.deepEqual(keptRows(w), before, 'nothing changed in the store (no start, no end, no report, nothing queued, no mailbox)');
  assertWaits(w, id, 'after show_choice');
  assert.deepEqual(reportsOf(w.h, 'orca'), [], 'no report');
  assert.equal(await jobsSetting(w), 'ask', 'the sender still asks first');
});

// Criterion 4 (spec: "An Orca chat that runs Antigravity": the user's yes in
// words, recorded with inbox and start, starts the job as in every app; a no
// ends it). Guard of kept behaviour: inbox with start and send with ends work
// in such a chat today; expected to pass now.
test('an Antigravity chat (a bot\'s Home Chat): after inbox and show_choice, a yes in words (inbox with start) starts the job as the user\'s word, and a no (send with ends, refused) ends it', T, async (t) => {
  const w = await unreadWorld(t, [['kq', 'the job to start'], ['kq', 'the job to refuse']]);
  const [yes, no] = w.ids;
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, 'antigravity') });
  for (const id of [yes, no]) {
    await inboxText(s, { id }, `set-up: the chat reads ${id}`);
    await showChoice(s, id); // its answer is the test above's
    assertWaits(w, id, `set-up: ${id} waits`);
  }

  const started = await s.client.call('inbox', { start: yes });
  assert.notEqual(started.isError, true, `inbox with start: ${textOf(started)}`);
  assert.ok(textOf(started).startsWith(`recorded: your user said to start job ${yes} on `), `the start is recorded: ${textOf(started)}`);
  const row = jobRow(w.h, 'orca', yes);
  assert.equal(row.start, 'word', 'the start is recorded as the user\'s word');
  assert.equal(typeof row.start_at, 'number', 'with its time');
  assert.equal(row.ended, null, 'the job has not ended');
  const again = await inboxText(s, { id: yes }, 'the started job read again');
  assert.ok(again.split('\n').some((line) => line.startsWith('Your user said to start this job on ')), `the job reads as started by the user's word: ${again}`);
  assert.equal(again.split('\n').at(-1), CLOSE_STARTED, 'the closing line of a started job');

  const ended = await s.client.call('send', { ends: no, outcome: 'refused', body: 'My user said no.' });
  assert.notEqual(ended.isError, true, `send with ends: ${textOf(ended)}`);
  assert.ok(textOf(ended).startsWith(`ended: job ${no} as refused.`), `the end is recorded: ${textOf(ended)}`);
  const refused = jobRow(w.h, 'orca', no);
  assert.deepEqual([refused.ended, refused.start], ['refused', 'none'], 'the job ended as refused, with no start');
  const ends = w.h.outbox('orca').filter((r) => r.kind === 'end').map((r) => JSON.parse(r.payload));
  assert.equal(ends.length, 1, 'one end is queued for the sender');
  assert.deepEqual([ends[0].notice, ends[0].outcome], [no, 'refused'], 'the end of the refused job');
});

// Criterion 3 (design decision 4 of the change: for a job that does not wait,
// show_choice keeps its answers). Guard of kept behaviour; expected to pass now.
test('an Antigravity chat (a bot\'s Home Chat): show_choice for an id that does not wait (unknown, not read, no job, started, ended) gives the same answer as in a Claude chat', T, async (t) => {
  const w = await unreadWorld(t, [['kq', 'to start'], ['kq', 'to end'], ['kq', 'left unread'], ['kq', 'a plain message', { job: false }]]);
  const [toStart, toEnd, unread, plain] = w.ids;
  const ps = ownChatListing(w, HOME_S, 'antigravity'); // OWN_S is a Claude chat there
  const agy = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps });
  const claude = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: OWN_S }, ps });
  await inboxText(agy, { id: toStart }, 'set-up: read the job to start');
  await inboxText(agy, { id: toEnd }, 'set-up: read the job to end');
  assert.notEqual((await agy.client.call('inbox', { start: toStart })).isError, true, 'set-up: started by word');
  assert.notEqual((await agy.client.call('send', { ends: toEnd, outcome: 'refused', body: 'no' })).isError, true, 'set-up: ended as refused');

  for (const [what, id, reason] of [
    ['an unknown id', UNKNOWN_ID, /^no choice: there is no job with this id\b/],
    ['a job that was not read', unread, /^no choice: read this job first\b/],
    ['a message that is no job', plain, /^no choice: that message is no job\b/],
    ['a job that started', toStart, /^no choice: this job already started by your user's word\b/],
    ['a job that ended', toEnd, /^no choice: this job already ended as refused\b/],
  ]) {
    const here = await showChoice(agy, id);
    const inClaude = await showChoice(claude, id);
    assert.equal(here.isError, true, `${what}: a refusal: ${textOf(here)}`);
    assert.match(textOf(here), reason, `${what}: the refusal keeps its reason: ${textOf(here)}`);
    assert.deepEqual(here, inClaude, `${what}: the same answer as in a Claude chat`);
  }
});

// Criteria 1, 2 and 5 (spec: "An Orca chat of another agent that Orca names":
// the check is an allow-list). Expected red until inbox and show_choice follow
// the chat's agent.
for (const agentType of ['antigravity', 'gemini', 'cursor']) {
  test(`a bot's Home Chat whose agent is ${agentType}: inbox without an id and again by id asks in words, and show_choice shows no choice`, T, async (t) => {
    const w = await unreadWorld(t, [['kq', BODY]]);
    const [id] = w.ids;
    const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps: ownChatListing(w, HOME_S, agentType) });
    assertAsksInWords(await inboxText(s, {}, `${agentType}: first read`), { id, first: true, what: `${agentType}, first read without an id` });
    assertAsksInWords(await inboxText(s, { id }, `${agentType}: read again`), { id, first: false, what: `${agentType}, read again by id` });
    assertNoChoiceShown(await showChoice(s, id), { id, what: `${agentType}, show_choice` });
    assertWaits(w, id, agentType);
  });
}

// Criterion 6 (spec: a chat of an Orca bot whose agent is Antigravity, not only
// its Home Chat). Expected red.
test('an Antigravity own chat of the bot (not its Home Chat): inbox asks in words and show_choice shows no choice', T, async (t) => {
  const w = await unreadWorld(t, [['kq/desk', BODY]]);
  const [id] = w.ids;
  const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: OWN_S }, ps: ownChatListing(w, OWN_S, 'antigravity') });
  const named = await s.client.call('whoami', { name: 'kq', chat: 'desk' });
  assert.notEqual(named.isError, true, `set-up: the own chat takes kq/desk: ${textOf(named)}`);
  assertAsksInWords(await inboxText(s, { id }, 'first read'), { id, first: true, what: 'own chat, first read' });
  assertAsksInWords(await inboxText(s, { id }, 'read again'), { id, first: false, what: 'own chat, read again' });
  assertNoChoiceShown(await showChoice(s, id), { id, what: 'own chat, show_choice' });
  assertWaits(w, id, 'own chat');
});

// The requirement names any chat whose agent Orca names, not only a bot's own
// chats: a worker and a chat outside a bot home have no inbox, but show_choice
// shows no choice there either. Expected red.
for (const [what, id, listing] of [
  ['an Antigravity worker of the bot (parentPaneKey set)', WORKER_S, (w) => ownChatListing(w, WORKER_S, 'antigravity', { worker: true })],
  ['an Antigravity chat in a project worktree (no bot home)', PROJECT_S, (w) => psOf([kqHome(w, [agentRow(HOME_S, 'claude')]), projectTree(w, [agentRow(PROJECT_S, 'antigravity'), agentRow(OWN2_S, 'codex')])])],
]) {
  test(`${what}: show_choice for a job that waits shows no choice`, T, async (t) => {
    const w = await readWorld(t);
    const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: id }, ps: listing(w) });
    assertNoChoiceShown(await showChoice(s, w.ids[0]), { id: w.ids[0], what });
    assertWaits(w, w.ids[0], what);
  });
}

// ------------------------------------------------------------ a Claude or Codex chat: the choice stays

// Criterion 7 (spec: "An Orca chat that runs Claude Code or Codex"). Guard of
// kept behaviour: an Antigravity chat stands beside the caller, so only the
// caller's own row decides; expected to pass now.
for (const agentType of ['claude', 'codex']) {
  test(`a ${agentType} chat (a bot's Home Chat), with an Antigravity chat beside it: inbox names show_choice with Orca's visible-line words, and show_choice shows the choice below the call`, T, async (t) => {
    const w = await unreadWorld(t, [['kq', BODY]]);
    const [id] = w.ids;
    const ps = psOf([kqHome(w, [agentRow(HOME_S, agentType), agentRow(OWN_S, 'antigravity'), agentRow(WORKER_S, 'antigravity', { worker: true })])]);
    const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: HOME_S }, ps });
    assertNamesShowChoice(await inboxText(s, { id }, 'first read'), { id, what: `${agentType}, first read` });
    assertNamesShowChoice(await inboxText(s, { id }, 'read again'), { id, what: `${agentType}, read again` });
    assertChoiceShown(await showChoice(s, id), { id, what: `${agentType}, show_choice` });
    assertWaits(w, id, agentType);
  });

  test(`a ${agentType} worker of the bot, with an Antigravity chat beside it: show_choice shows the choice below the call`, T, async (t) => {
    const w = await readWorld(t);
    const ps = psOf([kqHome(w, [agentRow(WORKER_S, agentType, { worker: true }), agentRow(HOME_S, 'antigravity')])]);
    const s = await orcaServer(t, w, { env: { ORCA_AGENT_SESSION_ID: WORKER_S }, ps });
    assertChoiceShown(await showChoice(s, w.ids[0]), { id: w.ids[0], what: `a ${agentType} worker` });
  });
}

// ------------------------------------------------------------ no clear agent type: the choice stays

// Criterion 8 (spec: "Orca does not clearly name the agent"; design decision 3
// of the change). Guard of kept behaviour; expected to pass now. The cases of
// the table of choice-page-only-by-agent.test.js: in each listing an
// Antigravity row stands where a check that is not strict about "clear" would
// find one. Each case: the env of the server, Orca's answer to worktree ps, and
// whether the chat still has an identity there. Where it has none (no id, an
// id that is no UUID, a failed or odd listing, the chat not listed or listed
// twice), it has no inbox either, so only show_choice is checked; where it
// has one (kq's Home Chat with no usable agentType), inbox is checked too.
const NO_CLEAR_TYPE = [
  ['no ORCA_AGENT_SESSION_ID', () => ({}), (w) => ownChatListing(w, HOME_S, 'antigravity'), false],
  ['an empty ORCA_AGENT_SESSION_ID', () => ({ ORCA_AGENT_SESSION_ID: '' }), (w) => psOf([kqHome(w, [agentRow('', 'antigravity'), agentRow(HOME_S, 'antigravity')])]), false],
  ['an ORCA_AGENT_SESSION_ID that is no UUID', () => ({ ORCA_AGENT_SESSION_ID: 'chat-one' }), (w) => psOf([kqHome(w, [agentRow('chat-one', 'antigravity')])]), false],
  ['orca worktree ps answers ok: false', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => ({ ok: false, error: { code: 'not_running', message: 'Orca is not running' } }), false],
  ['orca worktree ps rejects', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => new Error('orca: no answer'), false],
  ['orca worktree ps answers ok: true with no worktrees', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), () => ({ ok: true, result: {} }), false],
  ['the chat is not in the listing', () => ({ ORCA_AGENT_SESSION_ID: UNKNOWN_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 'antigravity'), agentRow(OWN_S, 'antigravity')])]), false],
  ['the chat is listed twice', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 'antigravity')]), projectTree(w, [agentRow(HOME_S, 'antigravity')])]), false],
  ['the row has no agentType (only a field named agent)', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [{ orcaSessionId: HOME_S, parentPaneKey: null, agent: 'antigravity', status: 'idle' }])]), true],
  ['the row\'s agentType is null', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, null)])]), true],
  ['the row\'s agentType is a number', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, 7)])]), true],
  ['the row\'s agentType is a list', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, ['antigravity'])])]), true],
  ['the row\'s agentType is empty', () => ({ ORCA_AGENT_SESSION_ID: HOME_S }), (w) => psOf([kqHome(w, [agentRow(HOME_S, '')])]), true],
];

for (const [what, env, ps, hasInbox] of NO_CLEAR_TYPE) {
  if (hasInbox) {
    test(`no clear agent type (${what}): inbox names show_choice and show_choice shows the choice below the call, as in a Claude chat`, T, async (t) => {
      const w = await unreadWorld(t, [['kq', BODY]]);
      const [id] = w.ids;
      const s = await orcaServer(t, w, { env: env(), ps: ps(w) });
      assertNamesShowChoice(await inboxText(s, { id }, `${what}: first read`), { id, what: `${what}, first read` });
      assertChoiceShown(await showChoice(s, id), { id, what: `${what}, show_choice` });
      assertWaits(w, id, what);
    });
  } else {
    test(`no clear agent type (${what}): show_choice shows the choice below the call, as in a Claude chat (no identity, so no inbox)`, T, async (t) => {
      const w = await readWorld(t);
      const s = await orcaServer(t, w, { env: env(), ps: ps(w) });
      assertChoiceShown(await showChoice(s, w.ids[0]), { id: w.ids[0], what });
      assertWaits(w, w.ids[0], what);
    });
  }
}
