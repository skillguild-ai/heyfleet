// The page of the choice against a stand-in app (step 7 of the change
// hand-over-jobs-with-trust-per-friend; "Done means" of its issue: against a
// stand-in app the page loads, asks for the state, and each press does what
// the scenarios say; a press on an old page changes nothing).
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The choice in the chat that got a job" (who sent it, the
//   app and the computer, the text, three buttons and the line under them),
//   "A press is checked against the record" (each time the choice is drawn it
//   asks for the state of its job; buttons only while the job waits; a later
//   press changes nothing and shows what holds; the page text is the same on
//   every read);
// design.md of the change, decision 18 (the page speaks MCP Apps; its data
//   comes only from choice_state and choice_press).
//
// The stand-in (test/core/helpers/choice-page.js) runs the page's one inline
// script with node:vm in a fake window and DOM. It forwards each tools/call of
// the page to a real tool server with choice true, on a set-up home with fake
// gcloud and Pub/Sub (choice-home.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { friendJobs } from '../../core/friends.js';
import { claimAnnouncements } from '../../core/notices.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { waitFor } from '../core/helpers/procs.js';
import {
  AT_ONCE_LINE, CHOICE_URI_TEXT, BUTTON_LABELS, openPage, drawn, pressAndWait,
} from '../core/helpers/choice-page.js';
import { serve, jobHome, waitingJobs, jobRow, reportsOf } from './choice-home.js';

const T = { timeout: 90_000, skip: SKIP };
const OTHER = { codex: 'claude-code', orca: 'claude-code', antigravity: 'codex', copilot: 'codex', 'claude-code': 'codex' };
const APP = { 'claude-code': 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot', orca: 'Orca', antigravity: 'Antigravity' };

// A home where `harness` has jobs from `other` that wait, and its tool server
// with choice true. `page(id)` does what the app does when the agent calls
// show_choice with `id`: it reads the page and opens it below the call.
async function standIn(t, harness, bodies) {
  const other = OTHER[harness];
  const h = await jobHome(t, harness, other);
  const jobs = await waitingJobs(h, harness, other, bodies);
  const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-page`), tokens: h.tokens, choice: true });
  const pages = [];
  t.after(() => {
    for (const p of pages) p.close();
  });
  const readHtml = async () => {
    const reply = await client.request('resources/read', { uri: CHOICE_URI_TEXT });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result.contents[0].text;
  };
  // The agent calls show_choice once for a job; an app that draws the page
  // again gives it the stored input and result of that first call.
  const firstResults = new Map();
  // answers: replies the host gives in place of the tool server (openPage);
  // draw false: do not wait for a drawn state.
  const page = async (id, { answers = [], draw = true } = {}) => {
    let toolResult = firstResults.get(id);
    if (toolResult === undefined) {
      toolResult = await client.call('show_choice', { id });
      assert.notEqual(toolResult.isError, true, JSON.stringify(toolResult));
      firstResults.set(id, toolResult);
    }
    const html = await readHtml();
    const p = openPage({ html, call: (params) => client.request('tools/call', params), toolInput: { id }, toolResult, answers });
    pages.push(p);
    if (draw) await drawn(p);
    return p;
  };
  const state = async (id) => (await client.call('choice_state', { id })).structuredContent;
  return { h, other, client, page, state, readHtml, ...jobs };
}

// What a drawn page shows for a job that waits.
function assertWaits(p, { state, other, h, body, where }) {
  const { els } = p;
  assert.equal(els.buttons.hidden, false, `${where}: the buttons are shown`);
  for (const [id, label] of Object.entries(BUTTON_LABELS)) {
    assert.equal(els[id].hidden, false, `${where}: ${id} is shown`);
    assert.notEqual(els[id].disabled, true, `${where}: ${id} can be pressed`);
    assert.equal(els[id].textContent.trim(), label, `${where}: the label of ${id}`);
  }
  assert.ok(els.from.textContent.includes(APP[other]), `${where}: who sent it names the app: ${els.from.textContent}`);
  assert.ok(els.from.textContent.includes(h.me(other).config.machine), `${where}: and the computer: ${els.from.textContent}`);
  assert.equal(els.text.textContent, body, `${where}: the text of the job`);
  assert.equal(els.line.textContent, AT_ONCE_LINE, `${where}: the line under the buttons`);
  assert.equal(els.said.textContent, state.said, `${where}: what holds now, as the program says`);
}

// What a drawn page shows for a job that does not wait.
function assertDecided(p, state, where) {
  assert.equal(p.els.buttons.hidden, true, `${where}: no buttons once the job does not wait`);
  assert.equal(p.els.said.textContent, state.said, `${where}: what holds, as the program says`);
}

// The protocol the page spoke: ui/initialize first, then initialized, then
// choice_state for the id it got by tool-input; every message JSON-RPC 2.0 to '*'.
function assertProtocol(p, id, where) {
  const messages = p.fromPage.map((x) => x.message);
  const init = messages.findIndex((m) => m.method === 'ui/initialize' && m.id !== undefined);
  const initialized = messages.findIndex((m) => m.method === 'ui/notifications/initialized' && m.id === undefined);
  const firstState = messages.findIndex((m) => m.method === 'tools/call' && m.params?.name === 'choice_state');
  assert.ok(init >= 0, `${where}: the page sends ui/initialize`);
  assert.ok(initialized > init, `${where}: then ui/notifications/initialized`);
  assert.ok(firstState > initialized, `${where}: then asks for the state`);
  for (const call of p.toolCalls('choice_state')) assert.deepEqual(call.params.arguments, { id }, `${where}: the state of its own job`);
  for (const { message, targetOrigin } of p.fromPage) {
    assert.equal(message.jsonrpc, '2.0', `${where}: JSON-RPC 2.0`);
    assert.equal(targetOrigin, '*', `${where}: posted to the host`);
  }
  const names = new Set(messages.filter((m) => m.method === 'tools/call').map((m) => m.params?.name));
  for (const name of names) assert.ok(['choice_state', 'choice_press'].includes(name), `${where}: the page calls only its own tools, not ${name}`);
}

test('codex: the page loads, asks for the state, shows the choice; Start, Do not and From now on always start each do what a press does; a press on an old page changes nothing and shows what holds', T, async (t) => {
  const s = await standIn(t, 'codex', ['one', 'two', 'three']);
  const { h, other, ids: [one, two, three], chat } = s;
  const html = await s.readHtml();

  // Two pages of the first job, both drawn while it waits.
  const first = await s.page(one);
  const old = await s.page(one);
  for (const [p, where] of [[first, 'first page'], [old, 'old page']]) {
    assertProtocol(p, one, where);
    assertWaits(p, { state: await s.state(one), other, h, body: 'one', where });
  }

  // Start.
  const started = await pressAndWait(first, 'start');
  assert.deepEqual(first.toolCalls('choice_press').map((m) => m.params.arguments), [{ id: one, choice: 'start' }]);
  assert.deepEqual([started.result.structuredContent.state, started.result.structuredContent.start], ['started', 'press']);
  const afterStart = await s.state(one);
  await waitFor(() => first.els.buttons.hidden === true, { what: 'the buttons to go once started' });
  assertDecided(first, afterStart, 'after Start');
  assert.equal(jobRow(h, 'codex', one).start, 'press');
  assert.equal(reportsOf(h, 'codex').length, 1, 'one report');
  assert.deepEqual(
    h.withStore('codex', (store) => claimAnnouncements(store, { chat, now: Date.now() })),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for main' },
  );

  // Do not, on the old page of the same job: it changes nothing and shows what holds.
  const rowBefore = jobRow(h, 'codex', one);
  const endsBefore = h.outbox('codex').filter((r) => r.kind === 'end').length;
  const late = await pressAndWait(old, 'do-not');
  assert.deepEqual(old.toolCalls('choice_press').map((m) => m.params.arguments), [{ id: one, choice: 'do-not' }]);
  assert.deepEqual([late.result.structuredContent.state, late.result.structuredContent.start], ['started', 'press']);
  await waitFor(() => old.els.buttons.hidden === true, { what: 'the old page to show what holds' });
  assertDecided(old, await s.state(one), 'old page after its press');
  assert.deepEqual(jobRow(h, 'codex', one), rowBefore, 'the job is as it was');
  assert.equal(h.outbox('codex').filter((r) => r.kind === 'end').length, endsBefore, 'nothing is sent');
  assert.equal(reportsOf(h, 'codex').length, 1, 'no second report');

  // A page drawn again after the decision, with the first call's result, asks
  // again and shows it, with no buttons. A new show_choice call is refused now.
  const refusedNow = await s.client.call('show_choice', { id: one });
  assert.ok(refusedNow.content[0].text.startsWith('no choice: '), refusedNow.content[0].text);
  const redrawn = await s.page(one);
  assertProtocol(redrawn, one, 'redrawn page');
  assertDecided(redrawn, await s.state(one), 'redrawn page');

  // Do not.
  const second = await s.page(two);
  assertWaits(second, { state: await s.state(two), other, h, body: 'two', where: 'second job' });
  await pressAndWait(second, 'do-not');
  assert.deepEqual(second.toolCalls('choice_press').map((m) => m.params.arguments), [{ id: two, choice: 'do-not' }]);
  await waitFor(() => second.els.buttons.hidden === true, { what: 'the buttons to go once refused' });
  const refused = await s.state(two);
  assert.deepEqual([refused.state, refused.ended], ['ended', 'refused']);
  assertDecided(second, refused, 'after Do not');
  const row = jobRow(h, 'codex', two);
  assert.deepEqual([row.ended, row.start, row.result], ['refused', 'none', 'The user said no.']);
  const ends = h.outbox('codex').filter((r) => r.kind === 'end').map((r) => JSON.parse(r.payload));
  assert.deepEqual(ends.map((e) => [e.notice, e.outcome, e.start]), [[two, 'refused', 'none']], 'one end goes to the sender');
  assert.equal(reportsOf(h, 'codex').length, 1, 'no report for Do not');

  // From now on always start.
  const third = await s.page(three);
  assertWaits(third, { state: await s.state(three), other, h, body: 'three', where: 'third job' });
  await pressAndWait(third, 'always');
  assert.deepEqual(third.toolCalls('choice_press').map((m) => m.params.arguments), [{ id: three, choice: 'always' }]);
  await waitFor(() => third.els.buttons.hidden === true, { what: 'the buttons to go once started' });
  const always = await s.state(three);
  assert.deepEqual([always.state, always.start], ['started', 'press']);
  assertDecided(third, always, 'after Always');
  const otherId = Buffer.from(h.me(other).idBytes).toString('hex');
  assert.equal(h.withStore('codex', (store) => friendJobs(store, otherId).jobs), 'at-once');
  assert.equal(reportsOf(h, 'codex').length, 2, 'a report for Always, as for Start');

  assert.equal(await s.readHtml(), html, 'the page text is the same after every press');
});

for (const harness of ['orca', 'antigravity', 'copilot']) {
  test(`${harness}: the page loads, asks for the state, shows the choice, and Start records the press`, T, async (t) => {
    const s = await standIn(t, harness, ['run the checks']);
    const { h, other, ids: [id] } = s;
    const p = await s.page(id);
    assertProtocol(p, id, harness);
    assertWaits(p, { state: await s.state(id), other, h, body: 'run the checks', where: harness });
    await pressAndWait(p, 'start');
    await waitFor(() => p.els.buttons.hidden === true, { what: 'the buttons to go once started' });
    assertDecided(p, await s.state(id), harness);
    assert.equal(jobRow(h, harness, id).start, 'press');
    assert.equal(reportsOf(h, harness).length, 1);
  });
}

// ============================================================ replies the page cannot use (after the review of 2026-12-25)
// The host may refuse a press (the user cancelled the app's own question, or
// the call timed out), or answer something the page cannot read. The page then
// asks for the state again and shows what holds, keeps the reason of a refused
// press in view, and never leaves buttons shown that cannot be pressed.

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const MALFORMED = { result: { content: [{ type: 'text', text: 'this is not JSON' }], isError: false } };

function assertButtonsUsable(p, where) {
  assert.equal(p.els.buttons.hidden, false, `${where}: the buttons are shown`);
  for (const id of Object.keys(BUTTON_LABELS)) {
    assert.equal(p.els[id].hidden, false, `${where}: ${id} is shown`);
    assert.notEqual(p.els[id].disabled, true, `${where}: ${id} can be pressed again`);
  }
}

test('codex: a press that the host refuses with a JSON-RPC error records nothing; the page asks for the state again, keeps "Not recorded: " with the reason in view beside what holds, and the buttons can be pressed again', T, async (t) => {
  const s = await standIn(t, 'codex', ['one']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  const states = p.answered('choice_state').length;
  p.answerNext('choice_press', { error: { code: -32000, message: 'the user cancelled the question of the app' } });
  p.press('start');
  await waitFor(() => p.answered('choice_press').length === 1, { what: 'the refused press to be answered' });
  await waitFor(() => p.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  const state = await s.state(id);
  assert.equal(state.state, 'waits', 'set-up: the job still waits');
  const said = p.els.said.textContent;
  assert.ok(said.startsWith('Not recorded: '), `the reason stays in view: ${said}`);
  assert.ok(said.includes('the user cancelled the question of the app'), `with the error message: ${said}`);
  assert.ok(said.includes(state.said), `and what holds: ${said}`);
  assertButtonsUsable(p, 'after a refused press');
  assert.equal(jobRow(h, 'codex', id).start, null, 'nothing is recorded');
  assert.equal(reportsOf(h, 'codex').length, 0);

  // The buttons work again: Start now counts.
  await pressAndWait(p, 'start');
  await waitFor(() => p.els.buttons.hidden === true, { what: 'the buttons to go once started' });
  assert.equal(jobRow(h, 'codex', id).start, 'press');
});

test('codex: a press answered with a result that is no error but cannot be read leaves no stuck buttons: the page asks for the state again and shows it, with buttons that can be pressed while the job waits', T, async (t) => {
  const s = await standIn(t, 'codex', ['one']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  const states = p.answered('choice_state').length;
  p.answerNext('choice_press', MALFORMED);
  p.press('do-not');
  await waitFor(() => p.answered('choice_press').length === 1, { what: 'the press to be answered' });
  await waitFor(() => p.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  const state = await s.state(id);
  assert.equal(state.state, 'waits', 'set-up: the host forwarded nothing, the job still waits');
  assertButtonsUsable(p, 'after an unreadable press answer');
  assert.ok(p.els.said.textContent.includes(state.said), `what holds is shown: ${p.els.said.textContent}`);
  assert.equal(jobRow(h, 'codex', id).ended, null);
});

test('codex: a state answer that the page cannot read hides the buttons: at the first drawing, and after they were shown', T, async (t) => {
  const s = await standIn(t, 'codex', ['one']);
  const { ids: [id] } = s;
  // At the first drawing.
  const first = await s.page(id, { answers: [['choice_state', MALFORMED]], draw: false });
  await waitFor(() => first.answered('choice_state').length >= 1, { what: 'the page to ask for the state' });
  await settle();
  assert.equal(first.els.buttons.hidden, true, 'no buttons for a state the page cannot read');

  // After the buttons were shown: a refused press, then an unreadable state.
  const later = await s.page(id);
  assertButtonsUsable(later, 'set-up: drawn while the job waits');
  const states = later.answered('choice_state').length;
  later.answerNext('choice_press', { error: { code: -32000, message: 'no answer in time' } });
  later.answerNext('choice_state', MALFORMED);
  later.press('start');
  await waitFor(() => later.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  assert.equal(later.els.buttons.hidden, true, 'no buttons once the state cannot be read');
});

// ============================================================ the server is lost (2026-12-27)
// GitHub Copilot answers a page's tool call with "MCP server not connected"
// when the chat's Heyfleet server is not running, also in a healthy chat that
// its open page brought back after the app unloaded it (seen live as this
// JSON-RPC error). The page then says to send any message in the chat to start
// it again, never to open a new chat, and does not show the raw error. Any
// other failure keeps its text. The host of the stand-in gives these answers
// in place of the tool server, so the page text is the real one of Copilot.

const LOST_MESSAGE =
  'MCP server not connected: heyfleet (no MCP server by that name is configured for this session. Session MCP configuration is not persisted, so a resumed session must be given mcpServers again.)';
const LOST_ERROR = { error: { code: -32603, message: LOST_MESSAGE } };
const LOST_RESULT = { result: { content: [{ type: 'text', text: LOST_MESSAGE }], isError: true } };
// SERVER_LOST_LINE of core/views.js, spelled out so that a wrong text is caught.
const LOST_LINE = 'Heyfleet is not running in this chat at the moment. Send any message in this chat to start it again, then try once more.';

function assertLostSaid(said, where) {
  assert.match(said, /Send any message in this chat/, `${where}: says to send a message in this chat: ${said}`);
  assert.doesNotMatch(said, /new chat/i, `${where}: never says to open a new chat: ${said}`);
  assert.doesNotMatch(said, /MCP server not connected/, `${where}: no raw error: ${said}`);
  assert.doesNotMatch(said, /mcpServers|session MCP/i, `${where}: nothing of the raw error: ${said}`);
}

for (const [what, lost] of [['a JSON-RPC error', LOST_ERROR], ['an isError result', LOST_RESULT]]) {
  test(`copilot, lost server: choice_state answered with ${what} of "MCP server not connected" shows the line to send a message in this chat, and no buttons`, T, async (t) => {
    const s = await standIn(t, 'copilot', ['run the checks']);
    const { ids: [id] } = s;
    const p = await s.page(id, { answers: [['choice_state', lost]], draw: false });
    await waitFor(() => p.answered('choice_state').length >= 1, { what: 'the page to ask for the state' });
    await settle();
    assert.equal(p.els.said.textContent, LOST_LINE);
    assertLostSaid(p.els.said.textContent, `load, ${what}`);
    assert.equal(p.els.buttons.hidden, true, 'no buttons');
  });
}

test('copilot, lost server: a press answered with "MCP server not connected", and the state asked again answered the same, says "Not recorded. " and the line, records nothing and shows no buttons', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  assertButtonsUsable(p, 'set-up: drawn while the job waits');
  const states = p.answered('choice_state').length;
  p.answerNext('choice_press', LOST_ERROR);
  p.answerNext('choice_state', LOST_ERROR);
  p.press('start');
  await waitFor(() => p.answered('choice_press').length === 1, { what: 'the press to be answered' });
  await waitFor(() => p.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  const said = p.els.said.textContent;
  assert.equal(said, `Not recorded. ${LOST_LINE}`);
  assertLostSaid(said, 'press');
  assert.equal(p.els.buttons.hidden, true, 'no buttons while Heyfleet cannot be asked');
  assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing is recorded');
  assert.equal(reportsOf(h, 'copilot').length, 0);
});

test('copilot, lost server: an isError press result that holds "MCP server not connected", then the same for the state, says the same', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  const states = p.answered('choice_state').length;
  p.answerNext('choice_press', LOST_RESULT);
  p.answerNext('choice_state', LOST_RESULT);
  p.press('do-not');
  await waitFor(() => p.answered('choice_press').length === 1, { what: 'the press to be answered' });
  await waitFor(() => p.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  assert.equal(p.els.said.textContent, `Not recorded. ${LOST_LINE}`);
  assertLostSaid(p.els.said.textContent, 'press, isError result');
  assert.equal(jobRow(h, 'copilot', id).ended, null, 'nothing is recorded');
});

test('another failure keeps its text: choice_state refused says "Heyfleet could not be asked: " with the message; a refused press, then a refused state, says "Not recorded: <message>." before it', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { ids: [id] } = s;
  const first = await s.page(id, { answers: [['choice_state', { error: { code: -32000, message: 'no answer in time' } }]], draw: false });
  await waitFor(() => first.answered('choice_state').length >= 1, { what: 'the page to ask for the state' });
  await settle();
  assert.equal(first.els.said.textContent, 'Heyfleet could not be asked: no answer in time');

  const later = await s.page(id);
  const states = later.answered('choice_state').length;
  later.answerNext('choice_press', { error: { code: -32000, message: 'the user cancelled the question of the app' } });
  later.answerNext('choice_state', { error: { code: -32603, message: 'the app closed the page' } });
  later.press('start');
  await waitFor(() => later.answered('choice_state').length > states, { what: 'the page to ask for the state again' });
  await settle();
  assert.equal(later.els.said.textContent, 'Not recorded: the user cancelled the question of the app. Heyfleet could not be asked: the app closed the page');
  for (const p of [first, later]) {
    assert.doesNotMatch(p.els.said.textContent, /Send any message in this chat/, `no lost-server line for another failure: ${p.els.said.textContent}`);
  }

  const other = await s.page(id, { answers: [['choice_state', { result: { content: [{ type: 'text', text: 'Heyfleet is not set up here.' }], isError: true } }]], draw: false });
  await waitFor(() => other.answered('choice_state').length >= 1, { what: 'the page to ask for the state' });
  await settle();
  assert.equal(other.els.said.textContent, 'Heyfleet could not be asked: Heyfleet is not set up here.');
});
