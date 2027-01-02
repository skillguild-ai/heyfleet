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
//
// Time (2027-01-01): each tool server runs on a held clock (fixtures/held-clock.js)
// installed right before it starts, and every page turn waits on p.settled()
// with no sleep or real-time polling. The per-test timeout is only a safety limit.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { friendJobs } from '../../core/friends.js';
import { claimAnnouncements } from '../../core/notices.js';
import { startToolServer } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { certs } from '../core/helpers/messages.js';
import { heldClock } from '../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../core/fixtures/held-watch.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import {
  AT_ONCE_LINE, CHOICE_URI_TEXT, BUTTON_LABELS, openPage, drawn, pressAndWait,
} from '../core/helpers/choice-page.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';
import { jobHome, waitingJobs, jobRow, reportsOf } from './choice-home.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const EMPTY_WAIT_MS = 1; // matches connectHome's fakeGoogle emptyWaitMs
const CLOSE_LIMIT_MS = 200;
const CALL_LIMIT_MS = 500;
const OTHER = { codex: 'claude-code', orca: 'claude-code', antigravity: 'codex', copilot: 'codex', 'claude-code': 'codex' };
const APP = { 'claude-code': 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot', orca: 'Orca', antigravity: 'Antigravity' };

// Tracks open DatabaseSync connections under `dir` so a failed teardown can
// close leaked scratch handles before folder removal (2027-01-01). Never
// called on a clean teardown, keeping omitted product closes visible.
function trackScratchDbs(s, dir) {
  const root = path.resolve(dir) + path.sep;
  const D = DatabaseSync.prototype;
  const origExec = D.exec;
  const origPrepare = D.prepare;
  const dbs = new Set();
  const note = (db) => {
    if (!db || !db.isOpen) return;
    let loc;
    try {
      loc = db.location();
    } catch {
      return;
    }
    if (typeof loc === 'string' && loc !== '' && path.resolve(loc).startsWith(root)) dbs.add(db);
  };
  D.exec = function exec(...args) {
    note(this);
    return origExec.apply(this, args);
  };
  D.prepare = function prepare(...args) {
    note(this);
    return origPrepare.apply(this, args);
  };
  s.onCleanup(() => {
    D.exec = origExec;
    D.prepare = origPrepare;
  });
  return () => {
    for (const db of dbs) {
      if (!db.isOpen) continue;
      try {
        if (db.isTransaction) origExec.call(db, 'ROLLBACK');
      } catch {
        // best-effort rollback before closing
      }
      try {
        db.close();
      } catch {
        // best-effort close
      }
    }
  };
}

function formatRejection(reason) {
  if (reason instanceof Error) return reason.stack || reason.message;
  try {
    return typeof reason === 'string' ? JSON.stringify(reason) : String(reason);
  } catch {
    return Object.prototype.toString.call(reason);
  }
}

// Awaits shutdown settlement on the held clock and fails by assertion on any
// rejection (including falsy reasons) while preserving the rejection details
// (2027-01-01).
async function assertShutdownFulfilled(clock, promise, what, limitMs) {
  let settled = false;
  let rejected = false;
  let reason;
  let value;
  Promise.resolve(promise).then(
    (v) => {
      value = v;
      settled = true;
    },
    (r) => {
      rejected = true;
      reason = r;
      settled = true;
    },
  );
  await clock.runDue();
  await clock.until(() => settled, what, limitMs);
  if (rejected) {
    assert.fail(`${what}: rejected unexpectedly (${formatRejection(reason)})`);
  }
  return value;
}

// One tool server of `harness` on `home`, on a held clock installed right
// before it starts and closed cleanly on that clock when the test ends.
async function serve(t, s, now, harness, home, { pubsub, tokens = TOKENS, choice } = {}) {
  const clock = heldClock(t, now);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
  const { input, output } = mcpStreams();
  const rawClient = mcpClient(input, output, { timeoutMs: null });
  const extra = choice === undefined ? {} : { choice };
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: {}, orca: async () => ({ ok: false }), input, output, submitTimeoutMs: 300, ...extra });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25, ...extra,
    });
  } else {
    server = await startToolServer({ harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300, ...extra });
  }
  s.onCleanup(async () => {
    try {
      const callsBefore = pubsub.calls.length;
      rawClient.end();
      await assertShutdownFulfilled(clock, server.closed, `the ${harness} tool server to close`, Math.max(outMs(), CLOSE_LIMIT_MS));
      await watch(clock, 50, () => {
        assert.equal(pubsub.calls.length, callsBefore, `no Google call from ${harness} after close`);
      });
    } catch (error) {
      forceCloseScratchDbs();
      throw error;
    }
  });
  const init = await clock.finish(rawClient.initialize(), `${harness} initialize`, CLOSE_LIMIT_MS);
  await clock.runDue();
  const requestLabel = (method, params) =>
    method === 'tools/call' && params?.name ? `${harness} tools/call ${params.name}` : `${harness} ${method}`;
  return {
    ...rawClient,
    init,
    call: (name, args) => clock.finish(rawClient.call(name, args), `${harness} tools/call ${name}`, CALL_LIMIT_MS),
    request: (method, params, opts) =>
      clock.finish(rawClient.request(method, params, opts), requestLabel(method, params), CALL_LIMIT_MS),
  };
}

// A home where `harness` has jobs from `other` that wait, and its tool server
// with choice true. `page(id)` does what the app does when the agent calls
// show_choice with `id`: it reads the page and opens it below the call.
async function standIn(t, harness, bodies) {
  const other = OTHER[harness];
  const h = await jobHome(t, harness, other);
  const jobs = await waitingJobs(h, harness, other, bodies);
  const client = await serve(t, h.s, h.now(), harness, h.home, { pubsub: h.mail.client(`${harness}-page`), tokens: h.tokens, choice: true });
  const pages = [];
  let hostError = null;
  const checkHost = () => {
    if (hostError) {
      const error = hostError;
      hostError = null;
      throw error;
    }
  };
  h.s.onCleanup(() => {
    for (const p of pages) p.close();
    checkHost();
  });
  const readHtml = async () => {
    const reply = await client.request('resources/read', { uri: CHOICE_URI_TEXT });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result.contents[0].text;
  };
  const callFromPage = async (params) => {
    try {
      return await client.request('tools/call', params);
    } catch (error) {
      if (error?.code === 'ERR_ASSERTION' && !hostError) hostError = error;
      throw error;
    }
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
    const p = openPage({ html, call: callFromPage, toolInput: { id }, toolResult, answers });
    const rawSettled = p.settled.bind(p);
    p.settled = async () => {
      await rawSettled();
      checkHost();
    };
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
  assert.equal(first.els.buttons.hidden, true, 'the buttons go once started');
  assertDecided(first, afterStart, 'after Start');
  assert.equal(jobRow(h, 'codex', one).start, 'press');
  assert.equal(reportsOf(h, 'codex').length, 1, 'one report');
  assert.deepEqual(
    h.withStore('codex', (store) => claimAnnouncements(store, { chat, now: h.now() })),
    { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for main' },
  );

  // Do not, on the old page of the same job: it changes nothing and shows what holds.
  const rowBefore = jobRow(h, 'codex', one);
  const endsBefore = h.outbox('codex').filter((r) => r.kind === 'end').length;
  const late = await pressAndWait(old, 'do-not');
  assert.deepEqual(old.toolCalls('choice_press').map((m) => m.params.arguments), [{ id: one, choice: 'do-not' }]);
  assert.deepEqual([late.result.structuredContent.state, late.result.structuredContent.start], ['started', 'press']);
  assert.equal(old.els.buttons.hidden, true, 'the old page shows what holds');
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
  assert.equal(second.els.buttons.hidden, true, 'the buttons go once refused');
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
  assert.equal(third.els.buttons.hidden, true, 'the buttons go once started');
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
    assert.equal(p.els.buttons.hidden, true, 'the buttons go once started');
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
  await p.settled();
  assert.equal(p.answered('choice_press').length, 1, 'the refused press was answered');
  assert.ok(p.answered('choice_state').length > states, 'the page asked for the state again');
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
  assert.equal(p.els.buttons.hidden, true, 'the buttons go once started');
  assert.equal(jobRow(h, 'codex', id).start, 'press');
});

test('codex: a press answered with a result that is no error but cannot be read leaves no stuck buttons: the page asks for the state again and shows it, with buttons that can be pressed while the job waits', T, async (t) => {
  const s = await standIn(t, 'codex', ['one']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  const states = p.answered('choice_state').length;
  p.answerNext('choice_press', MALFORMED);
  p.press('do-not');
  await p.settled();
  assert.equal(p.answered('choice_press').length, 1, 'the press was answered');
  assert.ok(p.answered('choice_state').length > states, 'the page asked for the state again');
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
  await first.settled();
  assert.ok(first.answered('choice_state').length >= 1, 'the page asked for the state');
  assert.equal(first.els.buttons.hidden, true, 'no buttons for a state the page cannot read');

  // After the buttons were shown: a refused press, then an unreadable state.
  const later = await s.page(id);
  assertButtonsUsable(later, 'set-up: drawn while the job waits');
  const states = later.answered('choice_state').length;
  later.answerNext('choice_press', { error: { code: -32000, message: 'no answer in time' } });
  later.answerNext('choice_state', MALFORMED);
  later.press('start');
  await later.settled();
  assert.ok(later.answered('choice_state').length > states, 'the page asked for the state again');
  assert.equal(later.els.buttons.hidden, true, 'no buttons once the state cannot be read');
});

// ============================================================ the server is lost (2026-12-27)
// GitHub Copilot answers a page's tool call with "MCP server not connected:
// heyfleet ..." when the chat's Heyfleet server is not running, also in a
// healthy chat that its open page brought back after the app unloaded it
// (seen live as this JSON-RPC error). Copilot's page, and only Copilot's, then
// says to send any message in the chat to start it again, never to open a new
// chat, does not show the raw error, and offers a button `retry` (Try again)
// while it shows no other button. Only an error that names Heyfleet's own
// server counts: "MCP server not connected: heyfleet" followed by no letter,
// digit, `_` or `-`, anywhere in the error message or in the text of an
// isError result. Any other failure, and every failure in another app's page,
// keeps its text (review of 2026-12-27). Each page is the one that app's
// server serves (resources/read), and the stand-in host gives these answers
// in place of the tool server.

const LOST_MESSAGE =
  'MCP server not connected: heyfleet (no MCP server by that name is configured for this session. Session MCP configuration is not persisted, so a resumed session must be given mcpServers again.)';
const lostError = (message = LOST_MESSAGE) => ({ error: { code: -32603, message } });
const lostResult = (text = LOST_MESSAGE) => ({ result: { content: [{ type: 'text', text }], isError: true } });
const LOST_ERROR = lostError();
const LOST_RESULT = lostResult();
// SERVER_LOST_LINE of core/views.js, spelled out so that a wrong text is caught.
const LOST_LINE = 'Heyfleet is not running in this chat at the moment. Send any message in this chat to start it again, then try once more.';
// Other texts that name Heyfleet's server: it ends the text, or stands inside it.
const HEYFLEET_LOST_TOO = [
  ['at the end of the text', 'MCP server not connected: heyfleet'],
  ['inside a longer text', 'Error calling the tool: MCP server not connected: heyfleet. Try later.'],
];
// Texts that do not name Heyfleet's server, or not in these words.
const NOT_HEYFLEET = [
  ['another server', 'MCP server not connected: other (no MCP server by that name is configured for this session.)'],
  ['a longer name with -', 'MCP server not connected: heyfleet-x (no MCP server by that name is configured for this session.)'],
  ['a longer name with _', 'MCP server not connected: heyfleet_x'],
  ['a longer name with a digit', 'MCP server not connected: heyfleet2'],
  ['other words', 'MCP server disconnected: heyfleet (the session ended)'],
];

const lines = (said) => said.split('Send any message in this chat').length - 1;
const retryShown = (p) => Boolean(p.els.retry) && p.els.retry.hidden !== true;

function assertLostSaid(said, where) {
  assert.match(said, /Send any message in this chat/, `${where}: says to send a message in this chat: ${said}`);
  assert.equal(lines(said), 1, `${where}: the line once: ${said}`);
  assert.doesNotMatch(said, /new chat/i, `${where}: never says to open a new chat: ${said}`);
  assert.doesNotMatch(said, /MCP server not connected/, `${where}: no raw error: ${said}`);
  assert.doesNotMatch(said, /mcpServers|session MCP/i, `${where}: nothing of the raw error: ${said}`);
}

function assertRetry(p, where) {
  assert.ok(p.els.retry, `${where}: the page has the button retry`);
  assert.equal(p.els.retry.hidden, false, `${where}: Try again is shown`);
  assert.notEqual(p.els.retry.disabled, true, `${where}: Try again can be pressed`);
  assert.equal(p.els.retry.textContent.trim(), 'Try again', `${where}: its label`);
  assert.equal(p.els.buttons.hidden, true, `${where}: no other button`);
}

// A page whose first choice_state gets `answer`, once it was answered.
async function loadedWith(s, id, answer) {
  const p = await s.page(id, { answers: [['choice_state', answer]], draw: false });
  await p.settled();
  assert.ok(p.answered('choice_state').length >= 1, 'the page asked for the state');
  return p;
}

// Presses `button` with the press answered by `pressAnswer` and the state asked
// again answered by `stateAnswer` (undefined: the tool server answers it).
async function pressWith(p, button, pressAnswer, stateAnswer) {
  const states = p.answered('choice_state').length;
  const presses = p.answered('choice_press').length;
  p.answerNext('choice_press', pressAnswer);
  if (stateAnswer !== undefined) p.answerNext('choice_state', stateAnswer);
  p.press(button);
  await p.settled();
  assert.ok(p.answered('choice_press').length > presses, 'the press was answered');
  assert.ok(p.answered('choice_state').length > states, 'the page asked for the state again');
}

// Presses Try again, with the state answered by `stateAnswer` (undefined: the
// tool server answers it). The button hides itself at the press.
async function retryWith(p, id, stateAnswer) {
  const states = p.answered('choice_state').length;
  assert.ok(p.els.retry, 'the page has the button retry');
  if (stateAnswer !== undefined) p.answerNext('choice_state', stateAnswer);
  p.press('retry');
  assert.equal(p.els.retry.hidden, true, 'Try again hides itself at the press');
  await p.settled();
  assert.ok(p.answered('choice_state').length > states, 'Try again asked for the state again');
  assert.deepEqual(p.toolCalls('choice_state').at(-1).params.arguments, { id }, 'for the same job');
}

test('copilot: before any failure, the button retry is there and hidden', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const p = await s.page(s.ids[0]);
  assert.ok(p.els.retry, 'the page has the button retry');
  assert.equal(p.els.retry.hidden, true, 'hidden at first');
  assert.equal(p.els.retry.textContent.trim(), 'Try again');
  assertButtonsUsable(p, 'drawn while the job waits');
});

for (const [what, lost] of [['a JSON-RPC error', LOST_ERROR], ['an isError result', LOST_RESULT]]) {
  test(`copilot, lost server: choice_state answered with ${what} of "MCP server not connected: heyfleet" shows the line, no buttons and Try again`, T, async (t) => {
    const s = await standIn(t, 'copilot', ['run the checks']);
    const p = await loadedWith(s, s.ids[0], lost);
    assert.equal(p.els.said.textContent, LOST_LINE);
    assertLostSaid(p.els.said.textContent, `load, ${what}`);
    assertRetry(p, `load, ${what}`);
  });
}

test('copilot, lost server: the same when the text names Heyfleet\'s server at its end or inside a longer text, as an error or as an isError result', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  for (const [what, message] of HEYFLEET_LOST_TOO) {
    for (const answer of [lostError(message), lostResult(message)]) {
      const p = await loadedWith(s, s.ids[0], answer);
      assert.equal(p.els.said.textContent, LOST_LINE, `${what}: ${JSON.stringify(answer)}`);
      assertRetry(p, what);
    }
  }
});

test('copilot: a text that does not name Heyfleet\'s server keeps the old text "Heyfleet could not be asked: <message>"', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  for (const [what, message] of NOT_HEYFLEET) {
    for (const answer of [lostError(message), lostResult(message)]) {
      const p = await loadedWith(s, s.ids[0], answer);
      assert.equal(p.els.said.textContent, `Heyfleet could not be asked: ${message}`, `${what}: ${JSON.stringify(answer)}`);
      assert.doesNotMatch(p.els.said.textContent, /Send any message in this chat/, `${what}: no advice`);
    }
  }
});

for (const [what, pressAnswer, stateAnswer] of [
  ['both JSON-RPC errors', LOST_ERROR, LOST_ERROR],
  ['an isError press result, then a JSON-RPC error', LOST_RESULT, LOST_ERROR],
  ['a JSON-RPC press error, then an isError result', LOST_ERROR, LOST_RESULT],
]) {
  test(`copilot, lost server: a lost press and a lost state read (${what}) say exactly "Not recorded. " and the line once, record nothing, and offer Try again`, T, async (t) => {
    const s = await standIn(t, 'copilot', ['run the checks']);
    const { h, ids: [id] } = s;
    const p = await s.page(id);
    assertButtonsUsable(p, 'set-up: drawn while the job waits');
    await pressWith(p, 'start', pressAnswer, stateAnswer);
    assert.equal(p.els.said.textContent, `Not recorded. ${LOST_LINE}`);
    assertLostSaid(p.els.said.textContent, `press, ${what}`);
    assertRetry(p, `press, ${what}`);
    assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing is recorded');
    assert.equal(jobRow(h, 'copilot', id).ended, null, 'nothing is recorded');
    assert.equal(reportsOf(h, 'copilot').length, 0);
  });
}

test('copilot, lost server: a lost press whose state read then fails another way keeps the line and adds the other error after it: "Not recorded. " + the line + " Heyfleet could not be asked: <message>"', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  await pressWith(p, 'start', LOST_ERROR, { error: { code: -32000, message: 'no answer in time' } });
  assert.equal(p.els.said.textContent, `Not recorded. ${LOST_LINE} Heyfleet could not be asked: no answer in time`);
  assertLostSaid(p.els.said.textContent, 'press, then a time-out');
  assertRetry(p, 'press, then a time-out');
  assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing is recorded');

  const q = await s.page(id);
  await pressWith(q, 'do-not', LOST_RESULT, { error: { code: -32603, message: 'the app closed the page' } });
  assert.equal(q.els.said.textContent, `Not recorded. ${LOST_LINE} Heyfleet could not be asked: the app closed the page`);
  assertRetry(q, 'press, then another error');
  assert.equal(jobRow(h, 'copilot', id).ended, null, 'nothing is recorded');
});

test('copilot, lost server: a lost press whose state read then works, with the job still waiting, begins with "Not recorded. " and the line once, and shows the three buttons again, not Try again', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  for (const [what, lost] of [['a JSON-RPC error', LOST_ERROR], ['an isError result', LOST_RESULT]]) {
    const p = await s.page(id);
    await pressWith(p, 'start', lost, undefined);
    const said = p.els.said.textContent;
    assert.ok(said.startsWith(`Not recorded. ${LOST_LINE}`), `${what}: ${said}`);
    assertLostSaid(said, `press, ${what}, then a good read`);
    assertButtonsUsable(p, `press, ${what}, then a good read`);
    assert.equal(retryShown(p), false, `${what}: no Try again beside the buttons`);
    assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing is recorded');
  }
});

test('copilot: a press refused with a text that does not name Heyfleet\'s server keeps "Not recorded: <message>." with no advice', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { ids: [id] } = s;
  for (const [what, message] of NOT_HEYFLEET) {
    const p = await s.page(id);
    await pressWith(p, 'start', lostError(message), undefined);
    const said = p.els.said.textContent;
    assert.ok(said.startsWith(`Not recorded: ${message}.`), `${what}: ${said}`);
    assert.doesNotMatch(said, /Send any message in this chat/, `${what}: no advice`);
  }
});

test('copilot, lost server: Try again after a lost load asks for the state of the same job again; with the server back it draws the choice with its three buttons', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, other, ids: [id] } = s;
  const p = await loadedWith(s, id, LOST_ERROR);
  assertRetry(p, 'set-up: lost');
  await retryWith(p, id, undefined);
  const state = await s.state(id);
  assertWaits(p, { state, other, h, body: 'run the checks', where: 'after Try again' });
  assert.equal(retryShown(p), false, 'Try again is hidden once the choice is drawn');
  assert.doesNotMatch(p.els.said.textContent, /Send any message in this chat/, `no advice once the server is back: ${p.els.said.textContent}`);
  // And the buttons work: Start now counts.
  await pressAndWait(p, 'start');
  assert.equal(p.els.buttons.hidden, true, 'the buttons go once started');
  assert.equal(jobRow(h, 'copilot', id).start, 'press');
});

test('copilot, lost server: Try again while the server is still lost shows the line and Try again again; a later Try again with the server back draws the choice', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { ids: [id] } = s;
  const p = await loadedWith(s, id, LOST_RESULT);
  await retryWith(p, id, LOST_ERROR);
  assert.equal(p.els.said.textContent, LOST_LINE);
  assertLostSaid(p.els.said.textContent, 'still lost');
  assertRetry(p, 'still lost');
  await retryWith(p, id, undefined);
  assertButtonsUsable(p, 'server back');
  assert.equal(retryShown(p), false, 'Try again is hidden');
});

test('copilot, lost server: Try again after a lost press whose state read failed another way draws the choice again with the server back', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  const p = await s.page(id);
  await pressWith(p, 'start', LOST_ERROR, { error: { code: -32000, message: 'no answer in time' } });
  assertRetry(p, 'set-up: lost press, then a time-out');
  await retryWith(p, id, undefined);
  assertButtonsUsable(p, 'after Try again');
  assert.equal(retryShown(p), false, 'Try again is hidden');
  assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing was recorded by the lost press');
});

test('another failure keeps its text in Copilot: choice_state refused says "Heyfleet could not be asked: " with the message; a refused press, then a refused state, says "Not recorded: <message>." before it', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { ids: [id] } = s;
  const first = await loadedWith(s, id, { error: { code: -32000, message: 'no answer in time' } });
  assert.equal(first.els.said.textContent, 'Heyfleet could not be asked: no answer in time');

  const later = await s.page(id);
  await pressWith(later, 'start', { error: { code: -32000, message: 'the user cancelled the question of the app' } }, { error: { code: -32603, message: 'the app closed the page' } });
  assert.equal(later.els.said.textContent, 'Not recorded: the user cancelled the question of the app. Heyfleet could not be asked: the app closed the page');
  for (const p of [first, later]) {
    assert.doesNotMatch(p.els.said.textContent, /Send any message in this chat/, `no lost-server line for another failure: ${p.els.said.textContent}`);
  }

  const other = await loadedWith(s, id, { result: { content: [{ type: 'text', text: 'Heyfleet is not set up here.' }], isError: true } });
  assert.equal(other.els.said.textContent, 'Heyfleet could not be asked: Heyfleet is not set up here.');
});

// The other apps that draw the choice page keep the old texts for the very
// input that gives the advice in Copilot, and never show Try again.
for (const harness of ['codex', 'orca', 'antigravity']) {
  test(`${harness}: the answer "MCP server not connected: heyfleet" keeps the old texts, with no advice and no Try again`, T, async (t) => {
    const s = await standIn(t, harness, ['run the checks']);
    const { h, ids: [id] } = s;
    const before = await s.page(id);
    assert.equal(retryShown(before), false, `${harness}: no Try again at first`);

    for (const [what, lost] of [['a JSON-RPC error', LOST_ERROR], ['an isError result', LOST_RESULT]]) {
      const p = await loadedWith(s, id, lost);
      assert.equal(p.els.said.textContent, `Heyfleet could not be asked: ${LOST_MESSAGE}`, `${harness}, load, ${what}`);
      assert.equal(retryShown(p), false, `${harness}, load, ${what}: no Try again`);
    }

    const pressed = await s.page(id);
    await pressWith(pressed, 'start', LOST_ERROR, LOST_ERROR);
    assert.equal(pressed.els.said.textContent, `Not recorded: ${LOST_MESSAGE}. Heyfleet could not be asked: ${LOST_MESSAGE}`, `${harness}: press, then the state`);
    assert.equal(retryShown(pressed), false, `${harness}: press: no Try again`);

    const good = await s.page(id);
    await pressWith(good, 'start', LOST_ERROR, undefined);
    assert.ok(good.els.said.textContent.startsWith(`Not recorded: ${LOST_MESSAGE}.`), `${harness}: press, then a good read: ${good.els.said.textContent}`);
    assert.doesNotMatch(good.els.said.textContent, /Send any message in this chat/, `${harness}: no advice`);
    assertButtonsUsable(good, `${harness}: press, then a good read`);
    assert.equal(jobRow(h, harness, id).start, null, 'nothing is recorded');
  });
}

// ------------------------------------------------------------ the second text of a lost server (2026-12-27)
// A live round in Copilot (app 1.0.129, runtime 1.0.126-4) found a second
// text: after an idle unload, a click on the chat in Copilot's list resumed it
// with no Heyfleet server, and the page's own call failed with "This session
// no longer has this MCP server." It names no server. In Copilot's page it
// counts exactly as the first text, as the sentence written so, followed by
// `.`, whitespace or the end, also inside a longer message. A sentence that
// only resembles it, and every other app's page, keep the old texts.

const SESSION_LOST = [
  ['the sentence alone', 'This session no longer has this MCP server.'],
  ['after a prefix', 'MCP error -32603: This session no longer has this MCP server.'],
  ['followed by a space', 'This session no longer has this MCP server (it was not given again)'],
  ['at the end, with no dot', 'MCP error -32603: This session no longer has this MCP server'],
];
const SESSION_LOST_MESSAGE = SESSION_LOST[0][1];
const SESSION_LOOK_ALIKE = [
  ['a longer word after it', 'This session no longer has this MCP server tool.'],
  ['other case', 'this session no longer has this mcp server.'],
  ['other words', 'This session still has this MCP server.'],
];
const noRawSession = (said, where) =>
  assert.doesNotMatch(said, /no longer has this MCP server/i, `${where}: no raw error: ${said}`);

test('copilot, lost server, second text: choice_state answered with "This session no longer has this MCP server", alone, after a prefix, before a space or at the end, as an error or an isError result, shows the line, no buttons and Try again', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  for (const [what, message] of SESSION_LOST) {
    for (const [form, answer] of [['error', lostError(message)], ['isError', lostResult(message)]]) {
      const p = await loadedWith(s, s.ids[0], answer);
      const where = `${what}, ${form}`;
      assert.equal(p.els.said.textContent, LOST_LINE, where);
      assertLostSaid(p.els.said.textContent, where);
      noRawSession(p.els.said.textContent, where);
      assertRetry(p, where);
    }
  }
});

test('copilot, lost server, second text: a lost press says "Not recorded. " and the line once, whatever the next state read gives', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, ids: [id] } = s;
  for (const [what, pressAnswer, stateAnswer] of [
    ['both the second text, as errors', lostError(SESSION_LOST_MESSAGE), lostError(SESSION_LOST_MESSAGE)],
    ['the second text as an isError result, then the first text', lostResult(SESSION_LOST[1][1]), LOST_ERROR],
    ['the first text, then the second text', LOST_RESULT, lostResult(SESSION_LOST_MESSAGE)],
  ]) {
    const p = await s.page(id);
    await pressWith(p, 'start', pressAnswer, stateAnswer);
    assert.equal(p.els.said.textContent, `Not recorded. ${LOST_LINE}`, what);
    assertLostSaid(p.els.said.textContent, what);
    noRawSession(p.els.said.textContent, what);
    assertRetry(p, what);
  }

  const timeout = await s.page(id);
  await pressWith(timeout, 'start', lostError(SESSION_LOST_MESSAGE), { error: { code: -32000, message: 'no answer in time' } });
  assert.equal(timeout.els.said.textContent, `Not recorded. ${LOST_LINE} Heyfleet could not be asked: no answer in time`);
  assertRetry(timeout, 'second text, then a time-out');

  const good = await s.page(id);
  await pressWith(good, 'do-not', lostResult(SESSION_LOST_MESSAGE), undefined);
  assert.ok(good.els.said.textContent.startsWith(`Not recorded. ${LOST_LINE}`), good.els.said.textContent);
  assertLostSaid(good.els.said.textContent, 'second text, then a good read');
  assertButtonsUsable(good, 'second text, then a good read');
  assert.equal(retryShown(good), false, 'no Try again beside the buttons');
  assert.equal(jobRow(h, 'copilot', id).start, null, 'nothing is recorded');
  assert.equal(jobRow(h, 'copilot', id).ended, null, 'nothing is recorded');
  assert.equal(reportsOf(h, 'copilot').length, 0);
});

test('copilot, lost server, second text: Try again while it is still lost shows the line and Try again again; with the server back it draws the choice', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { h, other, ids: [id] } = s;
  const p = await loadedWith(s, id, lostError(SESSION_LOST_MESSAGE));
  assertRetry(p, 'set-up: lost');
  await retryWith(p, id, lostResult(SESSION_LOST_MESSAGE));
  assert.equal(p.els.said.textContent, LOST_LINE);
  assertRetry(p, 'still lost');
  await retryWith(p, id, undefined);
  assertWaits(p, { state: await s.state(id), other, h, body: 'run the checks', where: 'after Try again' });
  assert.equal(retryShown(p), false, 'Try again is hidden once the choice is drawn');
});

test('copilot: a sentence that only resembles the second text keeps the old texts, with no advice', T, async (t) => {
  const s = await standIn(t, 'copilot', ['run the checks']);
  const { ids: [id] } = s;
  for (const [what, message] of SESSION_LOOK_ALIKE) {
    for (const answer of [lostError(message), lostResult(message)]) {
      const p = await loadedWith(s, id, answer);
      assert.equal(p.els.said.textContent, `Heyfleet could not be asked: ${message}`, `${what}: ${JSON.stringify(answer)}`);
      assert.doesNotMatch(p.els.said.textContent, /Send any message in this chat/, `${what}: no advice`);
    }
    const pressed = await s.page(id);
    await pressWith(pressed, 'start', lostError(message), undefined);
    assert.ok(pressed.els.said.textContent.startsWith(`Not recorded: ${message}.`), `${what}, press: ${pressed.els.said.textContent}`);
    assert.doesNotMatch(pressed.els.said.textContent, /Send any message in this chat/, `${what}, press: no advice`);
  }
});

for (const harness of ['codex', 'orca', 'antigravity']) {
  test(`${harness}: the second text "This session no longer has this MCP server." keeps the old texts, with no advice and no Try again`, T, async (t) => {
    const s = await standIn(t, harness, ['run the checks']);
    const { h, ids: [id] } = s;
    for (const [form, answer] of [['error', lostError(SESSION_LOST_MESSAGE)], ['isError', lostResult(SESSION_LOST_MESSAGE)]]) {
      const p = await loadedWith(s, id, answer);
      assert.equal(p.els.said.textContent, `Heyfleet could not be asked: ${SESSION_LOST_MESSAGE}`, `${harness}, load, ${form}`);
      assert.equal(retryShown(p), false, `${harness}, load, ${form}: no Try again`);
    }
    const pressed = await s.page(id);
    await pressWith(pressed, 'start', lostError(SESSION_LOST_MESSAGE), lostError(SESSION_LOST_MESSAGE));
    assert.equal(pressed.els.said.textContent, `Not recorded: ${SESSION_LOST_MESSAGE}. Heyfleet could not be asked: ${SESSION_LOST_MESSAGE}`, `${harness}: press, then the state`);
    assert.equal(retryShown(pressed), false, `${harness}: press: no Try again`);
    assert.doesNotMatch(pressed.els.said.textContent, /Send any message in this chat/, `${harness}: no advice`);
    assert.equal(jobRow(h, harness, id).start, null, 'nothing is recorded');
  });
}
