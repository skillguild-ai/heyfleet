// The plugin's mod against a real tool server of Claude Code, for finding 2 of
// the review of 2026-12-25 of step 9 (change
// hand-over-jobs-with-trust-per-friend): the state of a job is shared by every
// row of that job, and after a press on a choice or a change in the pane every
// job and the pane are read again.
// Written from the review, the spec and the interface of the mod, not from its
// code: spec chat-views "A press is checked against the record" (each time the
// choice is drawn it shows what holds) and "The panel of an app" (the state
// that holds after each change). The homes are real setups with fake gcloud and
// Pub/Sub (test/core/helpers/connect-home.js); the jobs go with the real tools,
// publisher and receiver before the tool server starts (choice-home.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs } from '../core/helpers/messages.js';
import { jobHome, waitingJobs, jobRow, readerChat, within } from '../plugins/choice-home.js';
import { engine, allText, buttonsOf, keyOf, press, AGENT_TOOL } from './mod-engine.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESS = 'claude-code';
const SERVER = 'plugin:heyfleet:heyfleet';
const PANE = 'heyfleet-panel';
const BAND = { hasSurvey: false, isWorking: false };

async function serve(t, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server = await startToolServer({
    harness: HARNESS, home: h.home, input, output, pubsub: h.mail.client('cc-review'), tokens: h.tokens, certs,
    mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300, choice: true,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the claude-code tool server to close');
  });
  await client.initialize();
  return client;
}
const wired = (client) => async (tool, args, { server }) => {
  if (server !== SERVER) throw new Error(`no server ${server}`);
  return client.call(tool, args ?? {});
};
const row = (id, toolUseId) => ({ tool_use_id: toolUseId, tool: AGENT_TOOL('show_choice'), input: { id }, isRunning: false, isErrored: false });
const choiceKeys = (tree) => Object.keys(buttonsOf(tree)).filter((k) => ['start', 'do-not', 'always'].includes(k));

// Claude Code with two friends, Codex and Copilot, each of which sent a job
// that waits for the user in the chat that holds `main`.
async function twoSenders(t) {
  const h = await jobHome(t, HARNESS, 'codex', 'copilot');
  h.befriend(HARNESS, 'copilot');
  for (const [keeper, owner] of [['copilot', HARNESS], [HARNESS, 'copilot']]) {
    const own = h.me(owner);
    const made = makeCard({ identity: own.identity, address: own.address, account: own.account, now: h.tick(), takes: 'long,jobs' });
    assert.equal(h.withStore(keeper, (store) => storeCard(store, made.card)).outcome, 'stored', `set-up: ${keeper} keeps the card of ${owner}`);
  }
  const { ids: [fromCodex] } = await waitingJobs(h, HARNESS, 'codex', ['a job from codex']);
  const { ids: [fromCopilot] } = await waitingJobs(h, HARNESS, 'copilot', ['a job from copilot']);
  return { h, fromCodex, fromCopilot };
}

// The pane as a mod that was just loaded draws it from the same server.
async function freshPane(client) {
  const en = await engine({ answer: wired(client) });
  const s = en.session({ id: readerChat(HARNESS) });
  await en.settled(s, 'AbovePrompt', BAND);
  return en.settled(s, 'Pane', {}, { requestId: PANE });
}

test('finding 2 with the real server: From now on always start in one row of a job leaves no buttons in its other row, and the open pane shows the new setting; removing the sender of another job in the pane takes that job\'s buttons away', T, async (t) => {
  const { h, fromCodex, fromCopilot } = await twoSenders(t);
  const client = await serve(t, h);
  const en = await engine({ answer: wired(client) });
  const s = en.session({ id: readerChat(HARNESS) });
  await en.settled(s, 'AbovePrompt', BAND);
  const paneBefore = await en.settled(s, 'Pane', {}, { requestId: PANE });
  const one = await en.settled(s, 'ToolUse', row(fromCodex, 'toolu_one'));
  const two = await en.settled(s, 'ToolUse', row(fromCodex, 'toolu_two'));
  const other = await en.settled(s, 'ToolUse', row(fromCopilot, 'toolu_other'));
  for (const [name, tree] of [['row one', one], ['row two', two], ['the other job', other]]) assert.equal(choiceKeys(tree).length, 3, `set-up: ${name} waits`);

  await press(en, s, buttonsOf(one).always);
  assert.equal(jobRow(h, HARNESS, fromCodex).start, 'press', 'set-up: the job started');
  const twoAfter = await en.settled(s, 'ToolUse', row(fromCodex, 'toolu_two'));
  assert.deepEqual(choiceKeys(twoAfter), [], 'the other row of the same job shows no buttons');
  assert.match(allText(twoAfter), /started/i, allText(twoAfter));
  const paneAfter = await en.settled(s, 'Pane', {}, { requestId: PANE });
  const paneNow = await freshPane(client);
  assert.notEqual(keyOf(paneNow), keyOf(paneBefore), 'set-up: the pane shows the setting of a friend (ask and at-once differ)');
  assert.equal(keyOf(paneAfter), keyOf(paneNow), 'the open pane shows what holds now: Codex at-once');

  const copilot = h.me('copilot');
  const remove = buttonsOf(paneAfter)[`remove:${copilot.code}`];
  assert.ok(remove, `set-up: the pane offers to remove Copilot: ${Object.keys(buttonsOf(paneAfter))}`);
  await press(en, s, remove);
  const otherAfter = await en.settled(s, 'ToolUse', row(fromCopilot, 'toolu_other'));
  assert.deepEqual(choiceKeys(otherAfter), [], 'the job of the removed sender shows no buttons');
  const state = await client.call('choice_state', { id: fromCopilot });
  assert.notEqual(state.structuredContent?.state, 'waits', `set-up: the server no longer offers it: ${JSON.stringify(state.structuredContent)}`);
});
