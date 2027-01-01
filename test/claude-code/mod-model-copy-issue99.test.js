// The plugin's mod (plugins/claude-code/hooks/mod.js) must switch on, and
// work, when every answer to its own `$.mcp.call` is the model's copy, as a
// user's settings with a hook for every tool on PostToolUse make it in Claude
// Code, whatever hooks the mod itself registers.
//
// Seen 2026-12-26 in the Claude desktop app, and in the real engine (Claude
// Code 2.1.358, mod-real-engine-issue99.test.js): with such a hook the mod's
// panel_state answers carry no `structuredContent`, so a mod that reads the
// state only from there never counts itself as on and draws nothing.
//
// Written from the requirement, Claude Code's own type file for mods and what
// the real engine gave a probe mod (2.1.358, a scratch config with one
// PostToolUse hook, matcher '*', running `true`), not from the mod's code:
// - the type file: where a hook may redact it, the result is "the model's
//   copy: no optional field, and a long one saved to a file", and "A
//   structured result's JSON is the last block, in place of the server's text
//   blocks";
// - the probe: without the hook the keys were content, isError,
//   structuredContent, serverContent; with it, content and isError only, and
//   content was one text block holding JSON.stringify(structuredContent), also
//   when the server's own text said something else; an error answer kept its
//   text; an answer of up to 49,030 characters came back whole, one of 50,530
//   or more came back as one text block of about 2,400 characters that starts
//   '<persisted-output>' and names a file, with no state in it.
//
// So the stand-in here (`modelCopy`) gives the mod, for every answer of its own
// calls: an error answer as its text; a structured answer as one text block of
// its JSON, or, from 50,000 characters, as the note of a saved file; and never
// structuredContent or serverContent. The tool server is real (a set-up home
// with a waiting job, as in mod-redaction-issue99.test.js) where the test needs
// a job or a friend, and a small stand-in where it needs one exact answer.
// Runs everywhere: CI has no `claude`.

process.env.TZ = 'UTC';

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs } from '../core/helpers/messages.js';
import { jobHome, waitingJobs, readerChat, jobRow, within } from '../plugins/choice-home.js';
import { engine, isPassed, allText, buttonsOf, press, result, errorResult, AGENT_TOOL } from './mod-engine.js';

// Each test holds Date where it stands (Node's mock timers, Date only, so the
// real tool server's timers and setImmediate stay real). The mod counts a read
// as fresh for FRESH_MS by Date.now, and on the real clock a slow run that
// passed FRESH_MS between a press and the next drawing made the mod read
// again, which hid a mod that dropped what the press answered (2027-01-01).
// No test here has subtests: one would hold Date a second time and fail at
// once.
beforeEach((t) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() }));

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESS = 'claude-code';
const SERVER = 'plugin:heyfleet:heyfleet';
const PANE = 'heyfleet-panel';
const CHOICE_KEYS = ['start', 'do-not', 'always'];
const SAVED_FROM = 50_000; // characters; 49,030 came back whole, 50,530 did not

// ------------------------------------------------------------ the model's copy

function modelCopy(answer) {
  const content = Array.isArray(answer?.content) ? answer.content : [];
  if (answer?.isError === true) return { content, isError: true };
  const sc = answer?.structuredContent;
  if (!sc || typeof sc !== 'object') return { content, isError: false };
  const text = JSON.stringify(sc);
  if (text.length >= SAVED_FROM) {
    const note = `<persisted-output>\nOutput too large (${(text.length / 1024).toFixed(1)}KB). Full output saved to: /scratch/tool-results/mcp-heyfleet-${text.length}.txt\n\nPreview (first 2KB):\n${text.slice(0, 2000)}\n...\n</persisted-output>`;
    return { content: [{ type: 'text', text: note }], isError: false };
  }
  return { content: [{ type: 'text', text }], isError: false };
}

// The stand-in engine whose every answer to the mod's own calls goes through
// `modelCopy`; `seen` records the keys the mod got for each call.
// `replace` gives, by tool, a text that stands in place of the whole answer,
// as a user's PostToolUse hook may put there (updatedMCPToolOutput).
async function copyingEngine(serve, { replace = {} } = {}) {
  const seen = [];
  const answer = async (tool, args, { server }) => {
    if (server !== SERVER) throw new Error(`no server ${server}`);
    const real = await serve(tool, args ?? {});
    const out = Object.hasOwn(replace, tool) ? { content: [{ type: 'text', text: replace[tool] }], isError: false } : modelCopy(real);
    seen.push({ tool, keys: Object.keys(out).join(', ') });
    return out;
  };
  const en = await engine({ answer });
  return { en, seen };
}

const summary = (s, seen) =>
  `the mod called panel_state ${s.callsOf('panel_state').length} time(s), choice_state ${s.callsOf('choice_state').length}, ` +
  `choice_press ${s.callsOf('choice_press').length}, panel_change ${s.callsOf('panel_change').length}; ` +
  `the keys it got: ${[...new Set(seen.map((x) => `{ ${x.keys} }`))].join(' ') || '(none)'}`;

async function serveReal(t, h) {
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
  return client;
}

const choiceUse = (id) => ({ tool_use_id: `toolu_${id.slice(0, 6)}`, tool: AGENT_TOOL('show_choice'), input: { id }, isRunning: false, isErrored: false });
const choiceButtons = (tree) => Object.keys(buttonsOf(tree)).filter((k) => CHOICE_KEYS.includes(k));
const lastGroup = (en) => en.nexts.filter((x) => x.event === 'ui.render' && x.e?.component === 'ToolGroup').at(-1);

// ------------------------------------------------------------ the stand-in itself

test('the stand-in of the model\'s copy: no structuredContent, the JSON as the only text block, an error kept, a long answer as the note of a saved file', () => {
  const plain = modelCopy({ content: [{ type: 'text', text: 'a plain sentence, not the state' }], structuredContent: { result: 'r', state: { ok: true } }, serverContent: {} });
  assert.deepEqual(plain, { content: [{ type: 'text', text: '{"result":"r","state":{"ok":true}}' }], isError: false });
  assert.deepEqual(modelCopy(errorResult('not set up: run heyfleet setup')), { content: [{ type: 'text', text: 'not set up: run heyfleet setup' }], isError: true });
  const long = modelCopy(result({ big: 'x'.repeat(SAVED_FROM) }));
  assert.equal(long.content.length, 1);
  assert.match(long.content[0].text, /^<persisted-output>\nOutput too large/);
  assert.ok(!('structuredContent' in long));
});

// ------------------------------------------------------------ the choice, the group and a press

test('with every answer the model\'s copy: the mod draws the choice under show_choice (asking choice_state), unfolds its group, and Start records the press', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const client = await serveReal(t, h);
  const { en, seen } = await copyingEngine((tool, args) => client.call(tool, args));
  const s = en.session({ id: readerChat(HARNESS) });

  const drawn = await en.settled(s, 'ToolUse', choiceUse(id));
  assert.ok(!isPassed(drawn), `the mod draws nothing under the show_choice call: ${summary(s, seen)}`);
  assert.ok(s.callsOf('choice_state').length > 0, `the mod never asks choice_state: ${summary(s, seen)}`);
  assert.deepEqual(choiceButtons(drawn), CHOICE_KEYS, `the choice's buttons:\n${allText(drawn)}`);
  assert.ok(allText(drawn).includes('please run the tests'), `the job's text in the choice:\n${allText(drawn)}`);

  en.nexts.length = 0;
  await en.settled(s, 'ToolGroup', { calls: [{ tool: AGENT_TOOL('show_choice'), input: { id } }] });
  assert.equal(lastGroup(en)?.e?.props?.isExpanded, true, `the group that holds the show_choice call stays folded: ${summary(s, seen)}`);

  await press(en, s, buttonsOf(drawn).start);
  assert.equal(s.callsOf('choice_press').length, 1, `one choice_press: ${summary(s, seen)}`);
  assert.equal(jobRow(h, HARNESS, id).start, 'press', 'the server recorded the press');
  const after = await en.settled(s, 'ToolUse', choiceUse(id));
  assert.deepEqual(choiceButtons(after), [], `no buttons once started:\n${allText(after)}`);
  assert.match(allText(after), /started/i, allText(after));
  assert.ok(!/Not recorded/i.test(allText(after)), `the press is not reported as failed:\n${allText(after)}`);
});

// ------------------------------------------------------------ the button and the pane

test('with every answer the model\'s copy: after an agent call the button stands above the prompt, and a change in the pane shows the new state', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const client = await serveReal(t, h);
  const { en, seen } = await copyingEngine((tool, args) => client.call(tool, args));
  const s = en.session({ id: 'chat-that-called-send' });
  await en.toolCall(s, AGENT_TOOL('send'), { input: {} });
  await en.idle(s);
  const band = await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false });
  assert.ok(buttonsOf(band).heyfleet, `no Heyfleet button above the prompt after the agent called send: ${summary(s, seen)}`);

  const codex = h.me('codex');
  let pane = await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.ok(!isPassed(pane), `the mod draws no pane: ${summary(s, seen)}`);
  assert.ok(allText(pane).includes(codex.address), `the pane shows the friend:\n${allText(pane)}`);
  const atOnce = buttonsOf(pane)[`at-once:${codex.code}`];
  assert.ok(atOnce, `the friend's switch "start at once" in the pane:\n${allText(pane)}`);
  assert.ok(String(atOnce.label).startsWith('○'), `not at-once before the press: ${atOnce.label}`);

  await press(en, s, atOnce);
  assert.equal(s.callsOf('panel_change').length, 1, `one panel_change: ${summary(s, seen)}`);
  pane = await en.settled(s, 'Pane', {}, { requestId: PANE });
  const label = String(buttonsOf(pane)[`at-once:${codex.code}`]?.label ?? '');
  assert.ok(label.startsWith('●'), `the pane shows the new state (start at once chosen): "${label}"\n${allText(pane)}`);
  assert.ok(!/Not done|could not be refreshed/i.test(allText(pane)), `the change is not reported as failed:\n${allText(pane)}`);
});

// ------------------------------------------------------------ not set up

test('with every answer the model\'s copy: a "not set up:" error of panel_state still counts the server as ours (the group of a show_choice call unfolds)', async () => {
  const { en, seen } = await copyingEngine(async (tool) => {
    if (tool === 'panel_state') return errorResult('not set up: run heyfleet setup in a terminal');
    return errorResult(`not set up: ${tool}`);
  });
  const s = en.session({ id: 'chat-not-set-up' });
  en.nexts.length = 0;
  await en.settled(s, 'ToolGroup', { calls: [{ tool: AGENT_TOOL('show_choice'), input: { id: 'job-1' } }] });
  assert.ok(s.callsOf('panel_state').length > 0, `the mod asks panel_state: ${summary(s, seen)}`);
  assert.equal(lastGroup(en)?.e?.props?.isExpanded, true, `the group stays folded: ${summary(s, seen)}`);
});

// ------------------------------------------------------------ an answer saved to a file

// A panel_state answer too long for the model's copy carries no state at all.
// What a caller can rightly expect then: no drawing fails, and nothing of a
// state that the mod never got is shown (no friend, no mailbox, no
// "Connected", no "No friends yet"); the mod may pass, or say it has no state.
test('with every answer the model\'s copy: a panel_state answer saved to a file makes no drawing fail and shows no state the mod did not get', async () => {
  const mailboxes = Array.from({ length: 600 }, (_, i) => ({ bot: `bot${i}`, name: `name-${'n'.repeat(60)}-${i}`, chat: null, since: null, fallback: false, press: false }));
  const state = {
    app: 'claude-code', address: 'owner/mac-a/claude-code', connected: true, problem: null, code: 'CODEME', codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: 'CODEFRIEND', state: 'friend', jobs: 'ask' }],
    addedYou: [], mailboxes, atOnceLine: '', pressOn: false,
  };
  assert.ok(JSON.stringify(state).length >= SAVED_FROM, 'set-up: the state is over the limit');
  const { en, seen } = await copyingEngine(async (tool) => {
    if (tool === 'panel_state') return result(state);
    return errorResult(`unexpected ${tool}`);
  });
  const s = en.session({ id: 'chat-long-answer', messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: AGENT_TOOL('whoami'), input: {} }] }] });
  for (const [component, props, options] of [
    ['AbovePrompt', { hasSurvey: false, isWorking: false }, {}],
    ['Pane', {}, { requestId: PANE }],
    ['ToolUse', choiceUse('job-long-1'), {}],
    ['ToolGroup', { calls: [{ tool: AGENT_TOOL('show_choice'), input: { id: 'job-long-1' } }] }, {}],
  ]) {
    let drawn;
    await assert.doesNotReject(async () => {
      drawn = await en.settled(s, component, props, options);
    }, `${component}: the drawing fails`);
    const text = allText(drawn);
    for (const part of ['owner/mac-b/codex', 'CODEFRIEND', 'CODEME', 'bot1/', 'Connected', 'No friends yet']) {
      assert.ok(!text.includes(part), `${component}: shows "${part}", which the mod never got: ${summary(s, seen)}\n${text.slice(0, 1500)}`);
    }
  }
});

// ------------------------------------------------------------ a text that is no answer

// A user's hook may replace the answer of a tool with any text (seen in a
// review, 2026-12-26, with {"redacted":true}: the mod took it for the state of
// panel_state, counted the server as ours and showed "Not connected" and "No
// friends yet" for a connected app with a friend). A text that is not the
// answer of the tool that was asked is no state: the mod does not switch on
// from it, and shows nothing of a state it never got.
const REDACTED = '{"redacted":true}';
const NO_STATE_WORDS = ['Not connected', 'Connected', 'No friends yet', 'Nobody', 'held by no chat', 'Friend code', 'please run the tests'];
const hasAny = (text, words) => words.filter((w) => text.includes(w));

test('with panel_state and choice_state answered by {"redacted":true}: for a set-up app with a friend, the mod does not switch on, draws no button, no choice and no pane state, and leaves the group folded', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const client = await serveReal(t, h);
  const { en, seen } = await copyingEngine((tool, args) => client.call(tool, args), { replace: { panel_state: REDACTED, choice_state: REDACTED } });
  // A chat that used Heyfleet before (its record) and whose agent calls send
  // now: the button would stand if the mod were on.
  const s = en.session({ id: readerChat(HARNESS), messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: AGENT_TOOL('whoami'), input: {} }] }] });
  await en.toolCall(s, AGENT_TOOL('send'), { input: {} });
  await en.idle(s);

  const band = await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false });
  assert.ok(s.callsOf('panel_state').length > 0, `set-up: the mod asks panel_state: ${summary(s, seen)}`);
  assert.ok(!buttonsOf(band).heyfleet, `the mod draws its button from ${REDACTED}, which is no answer of panel_state: ${summary(s, seen)}`);

  const use = await en.settled(s, 'ToolUse', choiceUse(id));
  assert.deepEqual(choiceButtons(use), [], `the mod draws the choice's buttons from no state: ${summary(s, seen)}\n${allText(use)}`);
  assert.deepEqual(hasAny(allText(use), [...NO_STATE_WORDS, 'started', 'waits']), [], `under the show_choice call the mod shows a state it never got:\n${allText(use)}`);
  assert.ok(isPassed(use), `the mod draws under the show_choice call although it is not on: ${summary(s, seen)}\n${allText(use)}`);

  en.nexts.length = 0;
  await en.settled(s, 'ToolGroup', { calls: [{ tool: AGENT_TOOL('show_choice'), input: { id } }] });
  assert.notEqual(lastGroup(en)?.e?.props?.isExpanded, true, `the mod unfolds the group: it switched on from ${REDACTED}: ${summary(s, seen)}`);

  const pane = await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.deepEqual(hasAny(allText(pane), NO_STATE_WORDS), [], `the pane shows a state the server never gave: ${summary(s, seen)}\n${allText(pane)}`);
});

test('with only choice_state answered by {"redacted":true}: the mod, on from a real panel_state, draws no choice buttons and no state of the job', T, async (t) => {
  const h = await jobHome(t, HARNESS, 'codex');
  const { ids: [id] } = await waitingJobs(h, HARNESS, 'codex', ['please run the tests']);
  const client = await serveReal(t, h);
  const { en, seen } = await copyingEngine((tool, args) => client.call(tool, args), { replace: { choice_state: REDACTED } });
  const s = en.session({ id: readerChat(HARNESS) });
  const use = await en.settled(s, 'ToolUse', choiceUse(id));
  assert.ok(s.callsOf('choice_state').length > 0, `set-up: the mod is on and asks choice_state: ${summary(s, seen)}`);
  assert.deepEqual(choiceButtons(use), [], `the mod draws the choice's buttons from no state:\n${allText(use)}`);
  assert.deepEqual(hasAny(allText(use), ['please run the tests', 'started', 'waits for your answer']), [], `the mod shows a state of the job it never got:\n${allText(use)}`);
});

// ------------------------------------------------------------ not set up: its message

test('with every answer the model\'s copy: a "not set up:" error of panel_state is shown in the pane, behind the button above the prompt', async () => {
  const MESSAGE = 'not set up: run heyfleet setup in a terminal, then start this app again';
  const { en, seen } = await copyingEngine(async (tool) => errorResult(tool === 'panel_state' ? MESSAGE : `not set up: ${tool}`));
  const s = en.session({ id: 'chat-used-heyfleet', messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: AGENT_TOOL('whoami'), input: {} }] }] });
  const band = await en.settled(s, 'AbovePrompt', { hasSurvey: false, isWorking: false });
  assert.ok(buttonsOf(band).heyfleet, `the button above the prompt in a chat that used Heyfleet: ${summary(s, seen)}`);
  await press(en, s, buttonsOf(band).heyfleet);
  assert.ok(s.opened.some((o) => o?.id === PANE), 'the button opens the pane');
  const pane = await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.ok(!isPassed(pane), `the mod draws the pane: ${summary(s, seen)}`);
  assert.ok(allText(pane).includes(MESSAGE), `the pane shows the message of the server:\n${allText(pane)}`);
  assert.deepEqual(hasAny(allText(pane), ['Connected', 'No friends yet', 'Nobody']), [], `the pane shows a state the server never gave:\n${allText(pane)}`);
});
