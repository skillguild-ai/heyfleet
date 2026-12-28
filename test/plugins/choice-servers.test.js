// The choice through each tool server, over MCP (step 7 of the change
// hand-over-jobs-with-trust-per-friend): core/tool-server.js (Claude Code,
// Codex, GitHub Copilot), plugins/orca/bin/server.js and
// plugins/antigravity/scripts/server.js.
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The choice in the chat that got a job", "A press is checked
//   against the record" (the page text is the same on every read, before and
//   after a press; a press counts only for a job of the app that the chat
//   runs in), "No card, no window and no web page", "Where each app shows the
//   choice and the panel" (until the live check of an app, nothing is drawn
//   there and inbox asks in words); message-delivery "A chat is told by a
//   fixed hint, as the wake table says" (the report after a press);
// design.md of the change, decisions 3 (no elicitation), 17, 18 (show_choice
//   is offered only in a plugin whose app draws the choice; the page tools
//   are for the page alone).
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); the jobs go with the real tools,
// publisher and receiver before the tool server starts (choice-home.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHOICE_SWITCH, CHOICE_PAGE, CHOICE_URI, PAGE_MIME } from '../../core/views.js';
import * as views from '../../core/views.js';
import { issueTicket } from '../../core/chats.js';
import { claimAnnouncements } from '../../core/notices.js';
import { captureProcessVersion } from '../../core/version.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { scratch } from '../core/helpers/procs.js';
import { JOB_WAITS_TOLD, JOB_WAITS } from '../core/helpers/answers.js';
import {
  AT_ONCE_LINE, CHOICE_URI_TEXT, PAGE_MIME_TEXT, CHOICE_TOOL_NAMES, JOB_CHOICE_TOLD, JOB_CHOICE,
} from '../core/helpers/choice-page.js';
import {
  HARNESSES, serve, textOf, jobHome, waitingJobs, jobRow, reportsOf,
} from './choice-home.js';

const T = { timeout: 90_000, skip: SKIP };
const OTHER = { 'claude-code': 'codex', codex: 'claude-code', copilot: 'codex', orca: 'claude-code', antigravity: 'codex' };
const APP = { 'claude-code': 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot', orca: 'Orca', antigravity: 'Antigravity' };

// The servers of every TCP or pipe server this process holds.
const listening = () => process.getActiveResourcesInfo().filter((name) => /ServerWrap|UDPWrap/i.test(name)).length;

const requestsToClient = (client) => client.messages.filter((m) => typeof m.method === 'string');

// The apps that serve the panel of step 8 (2026-12-25), its tools and its page.
const PANEL = ['codex', 'copilot', 'antigravity'];
const FIVE = ['friends', 'inbox', 'log', 'send', 'whoami'];
const PANEL_TOOLS = ['open_panel', 'panel_change', 'panel_state'];
const PANEL_URI_TEXT = 'ui://heyfleet/panel.html';
// The apps whose choice and panel the plugin's mod draws (step 9,
// 2026-12-25): the panel's page-only tools, and no page, also for the choice.
const MOD = ['claude-code'];
const MOD_PANEL_TOOLS = ['panel_change', 'panel_state'];

// The apps whose choice switch is on by default after the first round of live
// checks (Codex, Copilot, Orca), the second (Antigravity, where the choice was
// drawn and its Start started the job) and a later round in Claude Code's
// desktop app (its mod drew the choice and its Start started the job), all
// 2026-12-26: every app.
const CHOICE_ON_DEFAULT = ['codex', 'copilot', 'orca', 'antigravity', 'claude-code'];

// ============================================================ the switch is off

test('CHOICE_SWITCH is on for orca, codex, copilot, antigravity and claude-code', () => {
  for (const harness of HARNESSES) {
    assert.equal(CHOICE_SWITCH[harness], CHOICE_ON_DEFAULT.includes(harness), harness);
  }
});

for (const harness of HARNESSES) {
  const defaultOn = CHOICE_ON_DEFAULT.includes(harness);
  const offChoices = defaultOn ? [false] : [undefined, false];
  test(`${harness}: with the switch off (${defaultOn ? 'choice false override' : 'default or choice false'}), tools/list has none of the three tools and no choice page is served${PANEL.includes(harness) ? ' (the panel and its page are)' : `${MOD.includes(harness) ? ' (the two page-only tools of the panel are)' : ''}, initialize names no resources, and resources/list is an unknown method`}`, T, async (t) => {
    const h = await jobHome(t, harness, OTHER[harness]);
    for (const choice of offChoices) {
      const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-off-${choice}`), tokens: h.tokens, choice });
      const names = (await client.request('tools/list')).result.tools.map((tool) => tool.name);
      for (const name of CHOICE_TOOL_NAMES) assert.ok(!names.includes(name), `${harness} (choice ${choice}): ${name} is not listed`);
      if (PANEL.includes(harness)) {
        // The panel of the app is served there (2026-12-25): its three tools and
        // its page, and no tool and no page of the choice.
        assert.deepEqual([...names].sort(), [...FIVE, ...PANEL_TOOLS].sort(), `${harness} (choice ${choice}): the five tools and the panel's three`);
        assert.equal(typeof client.init.result.capabilities.resources, 'object', `${harness} (choice ${choice}): initialize names resources, for the panel page`);
        const list = await client.request('resources/list', {});
        assert.equal(list.error, undefined, JSON.stringify(list.error));
        assert.deepEqual(list.result.resources.map(({ uri }) => uri), [PANEL_URI_TEXT], `${harness} (choice ${choice}): only the panel page`);
        const read = await client.request('resources/read', { uri: CHOICE_URI_TEXT });
        assert.equal(read.error?.code, -32002, `${harness} (choice ${choice}): the choice page is an unknown resource`);
        continue;
      }
      const expected = MOD.includes(harness) ? [...FIVE, ...MOD_PANEL_TOOLS].sort() : FIVE;
      assert.deepEqual([...names].sort(), expected, `${harness} (choice ${choice}): the five tools of today${MOD.includes(harness) ? ' and the panel\'s page-only two' : ''}`);
      assert.equal(client.init.result.capabilities.resources, undefined, `${harness} (choice ${choice}): no resources`);
      assert.equal(client.init.result.capabilities.extensions, undefined, `${harness} (choice ${choice}): no UI extension`);
      for (const method of ['resources/list', 'resources/read']) {
        const reply = await client.request(method, method === 'resources/read' ? { uri: CHOICE_URI_TEXT } : {});
        assert.equal(reply.error?.code, -32601, `${harness} (choice ${choice}): ${method} is an unknown method`);
      }
    }
  });
}

test('codex: not set up, choice tools are listed by default and omitted when choice is false', T, async (t) => {
  const s = scratch(t, 'choice-bare-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  const defaultClient = await serve(t, 'codex', home, { pubsub: google.client('codex-bare-default') });
  const defaultNames = (await defaultClient.request('tools/list')).result.tools.map((tool) => tool.name);
  for (const name of CHOICE_TOOL_NAMES) assert.ok(defaultNames.includes(name), `default: ${name} is listed`);

  const offClient = await serve(t, 'codex', home, { pubsub: google.client('codex-bare-off'), choice: false });
  const offNames = (await offClient.request('tools/list')).result.tools.map((tool) => tool.name);
  for (const name of CHOICE_TOOL_NAMES) assert.ok(!offNames.includes(name), `choice false: ${name} is not listed`);
});

// ============================================================ the switch is on

function assertChoiceTools(tools, where, { page = true } = {}) {
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  for (const name of CHOICE_TOOL_NAMES) assert.ok(byName[name], `${where}: ${name} is listed`);
  if (page) assert.equal(byName.show_choice._meta?.ui?.resourceUri, CHOICE_URI_TEXT, `${where}: show_choice is drawn with the page`);
  else assert.equal(byName.show_choice._meta?.ui, undefined, `${where}: show_choice is drawn by the mod, with no page and no resourceUri`);
  const shown = byName.show_choice._meta?.ui?.visibility;
  assert.ok(shown === undefined || shown.includes('model'), `${where}: the agent sees show_choice`);
  assert.deepEqual(byName.choice_state._meta?.ui?.visibility, ['app'], `${where}: choice_state is for the page alone`);
  assert.deepEqual(byName.choice_press._meta?.ui?.visibility, ['app'], `${where}: choice_press is for the page alone`);
  assert.equal(byName.choice_press.annotations?.readOnlyHint, false, `${where}: choice_press is not read only`);
  assert.deepEqual(byName.choice_press.inputSchema.properties.choice.enum, ['start', 'do-not', 'always'], where);
  for (const name of CHOICE_TOOL_NAMES) assert.equal(typeof byName[name].title, 'string', `${where}: ${name} has a title`);
  for (const name of ['friends', 'inbox', 'log', 'send', 'whoami']) assert.ok(byName[name], `${where}: ${name} stays`);
}

async function readPage(client, where) {
  const reply = await client.request('resources/read', { uri: CHOICE_URI_TEXT });
  assert.equal(reply.error, undefined, `${where}: ${JSON.stringify(reply.error)}`);
  assert.equal(reply.result.contents.length, 1, where);
  const [content] = reply.result.contents;
  assert.equal(content.uri, CHOICE_URI_TEXT, where);
  assert.equal(content.mimeType, PAGE_MIME_TEXT, where);
  return content.text;
}

for (const harness of HARNESSES) {
  const other = OTHER[harness];
  const page = !MOD.includes(harness);
  const defaultOn = CHOICE_ON_DEFAULT.includes(harness);
  const choiceOpt = defaultOn ? undefined : true;
  test(`${harness}: with choice on (${defaultOn ? 'by default, choice omitted' : 'choice true override'}), the three tools are listed with their _meta, ${page ? 'the page is served, the same before and after a press' : 'no page is served (the mod draws the choice)'}, and Start records the press and wakes the chat that got the job`, T, async (t) => {
    const h = await jobHome(t, harness, other);
    const { ids: [id], there, chat } = await waitingJobs(h, harness, other, ['please run the tests']);
    const ports = listening();
    const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-on`), tokens: h.tokens, choice: choiceOpt });

    assertChoiceTools((await client.request('tools/list')).result.tools, harness, { page });
    let before;
    if (page) {
      assert.equal(typeof client.init.result.capabilities.resources, 'object', `${harness}: initialize names resources`);
      const list = await client.request('resources/list', {});
      assert.equal(list.error, undefined, JSON.stringify(list.error));
      assert.deepEqual(
        list.result.resources.map(({ uri, mimeType }) => ({ uri, mimeType })),
        [
          { uri: CHOICE_URI_TEXT, mimeType: PAGE_MIME_TEXT },
          ...(PANEL.includes(harness) ? [{ uri: PANEL_URI_TEXT, mimeType: PAGE_MIME_TEXT }] : []),
        ],
      );
      before = await readPage(client, harness);
      // Each app's own fixed page (2026-12-27): CHOICE_PAGE in every app but
      // GitHub Copilot, whose page gives the advice of a lost server.
      assert.equal(typeof views.choicePageFor, 'function', 'core/views.js exports choicePageFor');
      assert.equal(before, views.choicePageFor(harness), `${harness}: the page is choicePageFor(${harness})`);
      if (harness !== 'copilot') assert.equal(before, CHOICE_PAGE, `${harness}: the page is CHOICE_PAGE`);
      assert.equal(await readPage(client, harness), before, `${harness}: the same on a second read`);
    } else {
      assert.equal(client.init.result.capabilities.resources, undefined, `${harness}: initialize names no resources`);
      for (const method of ['resources/list', 'resources/read']) {
        const reply = await client.request(method, method === 'resources/read' ? { uri: CHOICE_URI_TEXT } : {});
        assert.equal(reply.error?.code, -32601, `${harness}: ${method} is an unknown method`);
      }
    }
    assert.equal(CHOICE_URI, CHOICE_URI_TEXT);
    assert.equal(PAGE_MIME, PAGE_MIME_TEXT);

    // The agent's call: no chat_ticket is given.
    const shown = await client.call('show_choice', { id });
    assert.notEqual(shown.isError, true, textOf(shown));
    assert.deepEqual(shown.structuredContent, { id });

    const state = await client.call('choice_state', { id });
    assert.notEqual(state.isError, true, textOf(state));
    assert.deepEqual(state.structuredContent, JSON.parse(state.content[0].text), `${harness}: the structured content is the state, the text its JSON`);
    assert.equal(state.content[0].text, JSON.stringify(state.structuredContent));
    const { said, ...rest } = state.structuredContent;
    assert.equal(typeof said, 'string');
    assert.deepEqual(rest, {
      id, state: 'waits', from: `${there}/alpha`, app: APP[other], machine: h.me(other).config.machine,
      senderVersion: captureProcessVersion(), senderVersionState: 'known',
      text: 'please run the tests', start: null, startAt: null, ended: null, endedAt: null, line: AT_ONCE_LINE,
    });

    const press = await client.call('choice_press', { id, choice: 'start' });
    assert.notEqual(press.isError, true, textOf(press));
    assert.equal(press.content[0].text, JSON.stringify(press.structuredContent));
    assert.deepEqual([press.structuredContent.state, press.structuredContent.start], ['started', 'press']);
    const row = jobRow(h, harness, id);
    assert.equal(row.start, 'press');
    assert.equal(typeof row.start_at, 'number');
    const reports = reportsOf(h, harness);
    assert.equal(reports.length, 1, `${harness}: one report`);
    assert.deepEqual([reports[0].state, reports[0].to_bot, reports[0].to_chat], ['unread', row.to_bot, row.to_chat]);
    const claimed = h.withStore(harness, (store) => claimAnnouncements(store, { chat, now: Date.now() }));
    assert.deepEqual(claimed, { claimed: 1, unread: 1, hint: 'heyfleet: 1 unread for main' }, `${harness}: the chat that got the job is woken`);

    const again = await client.call('choice_press', { id, choice: 'do-not' });
    assert.deepEqual([again.structuredContent.state, again.structuredContent.start], ['started', 'press'], `${harness}: a later press changes nothing`);
    assert.equal(jobRow(h, harness, id).ended, null);

    if (page) assert.equal(await readPage(client, harness), before, `${harness}: the same page text after the press`);
    assert.deepEqual(requestsToClient(client), [], `${harness}: no request to the client (no elicitation, no card)`);
    assert.equal(listening(), ports, `${harness}: no port is opened`);
  });
}

for (const harness of HARNESSES) {
  const other = OTHER[harness];
  test(`${harness}: with choice true, a job of another app's store is no job here: none, and a press changes nothing there`, T, async (t) => {
    const h = await jobHome(t, other, harness);
    const { ids: [id] } = await waitingJobs(h, other, harness, ['a job for the other app']);
    const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-foreign`), tokens: h.tokens, choice: true });
    const state = await client.call('choice_state', { id });
    assert.equal(state.structuredContent.state, 'none', textOf(state));
    const press = await client.call('choice_press', { id, choice: 'start' });
    assert.equal(press.structuredContent.state, 'none', textOf(press));
    const shown = await client.call('show_choice', { id });
    assert.ok(textOf(shown).startsWith('no choice: '), textOf(shown));
    const row = jobRow(h, other, id);
    assert.deepEqual([row.start, row.ended], [null, null], 'the job of the other app still waits');
    assert.deepEqual(reportsOf(h, other), [], 'no report there');
    assert.deepEqual(reportsOf(h, harness), [], 'no report here');
  });
}

test('codex: with choice true, Do not and Always through the server do what a press does', T, async (t) => {
  const h = await jobHome(t, 'codex', 'claude-code');
  const { ids: [no, always, next] } = await waitingJobs(h, 'codex', 'claude-code', ['do not', 'always', 'next']);
  const client = await serve(t, 'codex', h.home, { pubsub: h.mail.client('codex-two'), tokens: h.tokens, choice: true });

  const refused = await client.call('choice_press', { id: no, choice: 'do-not' });
  assert.deepEqual([refused.structuredContent.state, refused.structuredContent.ended], ['ended', 'refused'], textOf(refused));
  const row = jobRow(h, 'codex', no);
  assert.deepEqual([row.ended, row.start, row.result], ['refused', 'none', 'The user said no.']);
  const ends = h.outbox('codex').filter((r) => r.kind === 'end').map((r) => JSON.parse(r.payload));
  assert.equal(ends.length, 1, 'one end for the sender');
  assert.deepEqual([ends[0].notice, ends[0].outcome, ends[0].start], [no, 'refused', 'none']);
  assert.deepEqual(reportsOf(h, 'codex'), [], 'no report for Do not');

  const started = await client.call('choice_press', { id: always, choice: 'always' });
  assert.deepEqual([started.structuredContent.state, started.structuredContent.start], ['started', 'press'], textOf(started));
  const friends = await client.call('friends', { action: 'list' });
  const line = textOf(friends).split('\n').find((l) => l.startsWith(`${h.me('claude-code').address} — friend — `));
  assert.ok(line?.includes(' — jobs: at-once'), `friends list: ${textOf(friends)}`);
  assert.equal(reportsOf(h, 'codex').length, 1, 'one report for Always');
  // A job that was read before the setting keeps waiting.
  assert.equal((await client.call('choice_state', { id: next })).structuredContent.state, 'waits');
});

// ============================================================ inbox wording by default and override

// After the first round of live checks (2026-12-26), codex and copilot tell the
// agent to call show_choice by default (choice omitted), antigravity after the
// second round, and claude-code after its own live check saw the mod draw the
// choice (all 2026-12-26); an explicit boolean still overrides the default.
for (const harness of ['codex', 'copilot', 'claude-code', 'antigravity']) {
  const other = OTHER[harness];
  const defaultOn = CHOICE_ON_DEFAULT.includes(harness);
  test(`${harness}: inbox for a waiting job ${defaultOn ? 'tells the agent to call show_choice by default and asks in words with choice false' : 'asks in words by default and tells the agent to call show_choice with choice true'}`, T, async (t) => {
    const h = await jobHome(t, harness, other);
    const here = h.me(harness).address;
    const there = h.me(other).address;
    const sendJob = async (body) => {
      h.tick();
      const sent = await h.tools(other).send({ from: 'alpha', reply_to: `${there}/alpha`, to: `${here}/main`, body, job: true });
      assert.equal(sent.status, 'published', sent.text);
      const delivered = await h.deliver(harness);
      assert.ok(delivered.some((r) => r.kind === 'notice' && r.result === 'stored'));
      return sent.messageId;
    };
    const chat = `chat-inbox-${harness}`;
    const ticket = () => h.withStore(harness, (store) => issueTicket(store, { chat }));

    const idDefault = await sendJob('first job (default)');
    const idOverride = await sendJob('second job (override)');
    const defaultClient = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-inbox-default`), tokens: h.tokens });
    const named = await defaultClient.call('whoami', { name: 'main', chat_ticket: ticket() });
    assert.notEqual(named.isError, true, textOf(named));
    const first = textOf(await defaultClient.call('inbox', { id: idDefault, chat_ticket: ticket() }));
    assert.equal(first.split('\n')[1], defaultOn ? JOB_CHOICE_TOLD : JOB_WAITS_TOLD, `${harness} default first read: ${first}`);
    const again = textOf(await defaultClient.call('inbox', { id: idDefault, chat_ticket: ticket() }));
    assert.equal(again.split('\n')[1], defaultOn ? JOB_CHOICE : JOB_WAITS, `${harness} default read again: ${again}`);

    const overrideClient = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-inbox-override`), tokens: h.tokens, choice: !defaultOn });
    const overFirst = textOf(await overrideClient.call('inbox', { id: idOverride, chat_ticket: ticket() }));
    assert.equal(overFirst.split('\n')[1], defaultOn ? JOB_WAITS_TOLD : JOB_CHOICE_TOLD, `${harness} override first read: ${overFirst}`);
    const overAgain = textOf(await overrideClient.call('inbox', { id: idOverride, chat_ticket: ticket() }));
    assert.equal(overAgain.split('\n')[1], defaultOn ? JOB_WAITS : JOB_CHOICE, `${harness} override read again: ${overAgain}`);
  });
}
