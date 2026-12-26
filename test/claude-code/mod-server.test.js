// The plugin's mod (plugins/claude-code/hooks/mod.js) against a real tool
// server of Claude Code (core/tool-server.js, with the choice and the press
// switched on for the test): step 9 of the change
// hand-over-jobs-with-trust-per-friend. The stand-in of Claude Code's engine
// (mod-engine.js) sends each `$.mcp.call` of the mod to the server's MCP
// client.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The choice in the chat that got a job" (Start,
// Do not, From now on always start), "A press is checked against the record"
// (an old choice after a restart), "The panel of an app" (the switch, the
// mailboxes, the press on a held row as a link that Claude Code itself opens,
// a row that no chat holds has none),
// "Where each app shows the choice and the panel" (Claude Code) and "The panel
// button of Claude Code only in chats that use Heyfleet"; design.md of the
// change, decisions 12, 18, 40, 43, 44, 64 to 66.
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); the jobs go with the real tools,
// publisher and receiver before the tool server starts (choice-home.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { setChat, writeClaudeChat } from '../../core/chats.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE, HOUR, DAY } from '../core/helpers/messages.js';
import { jobHome, waitingJobs, jobRow, reportsOf, readerChat, within } from '../plugins/choice-home.js';
import { engine, isPassed, allText, linesOf, linksOf, buttonsOf, press, AGENT_TOOL } from './mod-engine.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESS = 'claude-code';
const SERVER = 'plugin:heyfleet:heyfleet';
const PANE = 'heyfleet-panel';
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';
const L1 = 'local_ab12-cd';
const L2 = 'local_ef34-gh';
const link = (localId) => `claude://code/continue?session=${localId}`;
const textOf = (r) => r.content.map((c) => c.text).join('');

const pad = (n) => String(n).padStart(2, '0');
const local = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// A real Claude Code tool server with the choice and the press on.
async function serve(t, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server = await startToolServer({
    harness: HARNESS, home: h.home, input, output, pubsub: h.mail.client('cc-mod'), tokens: h.tokens, certs,
    mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
    choice: true, panelPress: true,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the claude-code tool server to close');
  });
  await client.initialize();
  return { client };
}

// The mod's calls go to the server; any other server name is refused.
const wired = (client) => async (tool, args, { server }) => {
  if (server !== SERVER) throw new Error(`no server ${server}`);
  return client.call(tool, args ?? {});
};

const choiceUse = (id) => ({ tool_use_id: `toolu_${id.slice(0, 6)}`, tool: AGENT_TOOL('show_choice'), input: { id }, isRunning: false, isErrored: false });
const CHOICE_KEYS = ['start', 'do-not', 'always'];
const choiceButtons = (tree) => Object.keys(buttonsOf(tree)).filter((k) => CHOICE_KEYS.includes(k));

// ============================================================ the choice

test('the mod and the server: Start on a waiting job records a press and writes the report; after a restart no buttons and it says started; Do not on the old choice changes nothing', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const { client } = await serve(t, h);
  const en = await engine({ answer: wired(client) });
  const s = en.session({ id: readerChat(HARNESS) });
  await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false }); // the band first, as in the app
  const old = await en.settled(s, 'ToolUse', choiceUse(id));
  assert.ok(!isPassed(old), 'the mod draws the choice');
  assert.deepEqual(choiceButtons(old), CHOICE_KEYS, allText(old));
  assert.ok(allText(old).includes('please run the tests'), allText(old));
  assert.ok(allText(old).includes(h.me('codex').config.machine), 'the computer that sent it');

  await press(en, s, buttonsOf(old).start);
  const row = jobRow(h, HARNESS, id);
  assert.equal(row.start, 'press', 'started by a press');
  assert.equal(typeof row.start_at, 'number');
  assert.equal(reportsOf(h, HARNESS).length, 1, 'Heyfleet\'s report is written');

  // The app is started again: a new register asks the server again.
  const again = await engine({ answer: wired(client) });
  const s2 = again.session({ id: readerChat(HARNESS) });
  await again.settled(s2, 'AbovePrompt', { hasSurvey: false, isWorking: false }); // the band first, as in the app
  const drawn = await again.settled(s2, 'ToolUse', choiceUse(id));
  assert.deepEqual(choiceButtons(drawn), [], 'no buttons');
  assert.match(allText(drawn), /started/i, allText(drawn));

  // Do not on the choice drawn before the press.
  const outboxBefore = h.outbox(HARNESS).length;
  await press(en, s, buttonsOf(old)['do-not']);
  const still = jobRow(h, HARNESS, id);
  assert.equal(still.start, 'press', 'still started');
  assert.equal(still.ended, null, 'not ended');
  assert.equal(reportsOf(h, HARNESS).length, 1, 'no second report');
  assert.equal(h.outbox(HARNESS).length, outboxBefore, 'nothing new in the outbox: nothing sent');
});

test('the mod and the server: Do not ends a job as refused; From now on always start sets the sender to at-once', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [no, always] } = await waitingJobs(h, HARNESS, 'codex', ['do not', 'always']);
  const { client } = await serve(t, h);
  const en = await engine({ answer: wired(client) });
  const s = en.session({ id: readerChat(HARNESS) });
  await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false }); // the band first, as in the app

  await press(en, s, buttonsOf(await en.settled(s, 'ToolUse', choiceUse(no)))['do-not']);
  assert.equal(jobRow(h, HARNESS, no).ended, 'refused');

  await press(en, s, buttonsOf(await en.settled(s, 'ToolUse', choiceUse(always))).always);
  assert.equal(jobRow(h, HARNESS, always).start, 'press');
  const friends = textOf(await client.call('friends', { action: 'list' }));
  const line = friends.split('\n').find((l) => l.startsWith(`${h.me('codex').address} — friend — `));
  assert.ok(line?.includes(' — jobs: at-once'), `friends list: ${friends}`);
  const after = await en.settled(s, 'ToolUse', choiceUse(no));
  assert.deepEqual(choiceButtons(after), [], 'the refused job shows no buttons');
});

// ============================================================ the pane and the button

// Codex is a friend, Copilot added this app; chat 1 holds kq/home; chats 1
// and 2 have their local ids recorded, as the prompt hook writes them; a
// message from Codex waits for qa/review, which no chat holds.
async function panelHome(t) {
  const h = connectHome(t);
  await h.installAll(HARNESS, 'codex', 'copilot');
  h.befriend(HARNESS, 'codex');
  h.keepHello(HARNESS, h.me('copilot'));
  h.cardArrives(HARNESS, 'copilot');
  const since = Date.now() - HOUR;
  h.withStore(HARNESS, (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', now: since }).status, 'set');
    writeClaudeChat(store, C1, { pid: 4242, local: L1 });
    writeClaudeChat(store, C2, { pid: 4243, local: L2 });
  });
  const there = h.me('codex');
  h.withStore(HARNESS, (store) => {
    store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
       VALUES (?, 'notice', ?, 'alpha', ?, 'qa', 'review', ?, 'a message', ?, ?, ?, 'none', 1, 'unread')`,
    ).run('b'.repeat(32), there.id, `${there.address}/alpha`, `${there.address}/alpha`, Date.now() - MINUTE, Date.now() + DAY, there.account);
  });
  return { h, since };
}

test('the mod and the server: the pane shows the friends and the mailboxes as the server holds them; the switch shows at-once in friends list; the held row is a link to its chat, and after a move and Refresh to the new chat; qa/review has no link', T, async (t) => {
  const { h, since } = await panelHome(t);
  const { client } = await serve(t, h);
  const en = await engine({ answer: wired(client) });
  const s = en.session({ id: C1 });
  await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false }); // the band first, as in the app
  let drawn = await en.settled(s, 'Pane', {}, { requestId: PANE });
  const text = allText(drawn);
  const lines = linesOf(drawn);
  const codex = h.me('codex');
  for (const part of ['Heyfleet in Claude Code', 'Connected', h.me(HARNESS).address, h.me(HARNESS).code, codex.address, codex.code, h.me('copilot').code]) {
    assert.ok(text.includes(part), `the pane shows ${part}:\n${text}`);
  }
  for (const row of [`kq/home — chat ${C1} since ${local(since)}`, 'main/home — held by no chat — the fallback name', 'qa/review — held by no chat']) {
    assert.ok(lines.some((l) => l.includes(row)), `the row "${row}":\n${text}`);
  }
  assert.ok(!Object.keys(buttonsOf(drawn)).some((k) => k.startsWith('open:')), 'no open button');
  let links = linksOf(drawn);
  assert.deepEqual(links.map((l) => l.href), [link(L1)], 'one link: the chat that holds kq/home');
  assert.ok(String(links[0].label).includes(`kq/home — chat ${C1}`), links[0].label);
  assert.ok(!links.some((l) => String(l.label).includes('qa/review')), 'qa/review: no link');

  // The switch of the friend.
  await press(en, s, buttonsOf(drawn)[`at-once:${codex.code}`]);
  const friends = textOf(await client.call('friends', { action: 'list' }));
  const line = friends.split('\n').find((l) => l.startsWith(`${codex.address} — friend — `));
  assert.ok(line?.includes(' — jobs: at-once'), `friends list: ${friends}`);

  // kq/home moves to chat 2; after Refresh the row links to chat 2.
  h.withStore(HARNESS, (store) => assert.equal(setChat(store, { chat: C2, bot: 'kq', now: Date.now() }).status, 'set'));
  drawn = await en.settled(s, 'Pane', {}, { requestId: PANE });
  await press(en, s, buttonsOf(drawn).refresh);
  drawn = await en.settled(s, 'Pane', {}, { requestId: PANE });
  links = linksOf(drawn);
  assert.deepEqual(links.map((l) => l.href), [link(L2)], 'the new chat\'s link');
  assert.ok(String(links[0].label).includes(`kq/home — chat ${C2}`), links[0].label);
  for (const c of s.callsOf('panel_change')) assert.notEqual(c.args?.action, 'open', 'the mod never sends open');
});

test('the mod and the server: the button above the prompt stands in the chat that holds a name, not in another chat with no Heyfleet call', T, async (t) => {
  const { h } = await panelHome(t);
  const { client } = await serve(t, h);
  const en = await engine({ answer: wired(client) });
  const props = { hasSurvey: false, isWorking: false };
  const named = await en.settled(en.session({ id: C1 }), 'AbovePrompt', props);
  assert.ok(buttonsOf(named).heyfleet, 'the chat that holds kq/home has the button');
  const other = await en.settled(en.session({ id: 'chat-without-heyfleet' }), 'AbovePrompt', props);
  assert.ok(isPassed(other), 'another chat: the band passes');
  assert.ok(!buttonsOf(other).heyfleet);
});
