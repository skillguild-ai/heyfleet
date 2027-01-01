// The plugin's mod in the Claude Code desktop app (plugins/claude-code/hooks/mod.js)
// after the review of 2026-12-25 of step 9 of the change
// hand-over-jobs-with-trust-per-friend, against the stand-in engine
// (mod-engine.js) and a stand-in tool server that can hold an answer back.
// Written from the review, the spec and the interface of the mod, not from its
// code: spec chat-views "Where each app shows the choice and the panel" (the
// choice below the agent's call), "The panel button of Claude Code only in
// chats that use Heyfleet" (only this plugin's tools count), "A press is
// checked against the record" (each time the choice is drawn it asks the
// program) and "The panel of an app" (the state that holds after each change;
// one change at a time, as the panel page does). The findings of the review:
// 2 (the state shared by job, read again without a loop), 3 (the pane's
// requests in order), 4 (only this plugin's tools), 5 (a failed first lookup
// tried again, a bounded number of times) and 6 (the mod changes a component
// only when it is on). Finding 1 needs no test here (the press stays behind its
// switch). The same with the real tool server: mod-review-server.test.js.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_SETUP_URL } from '../core/helpers/not-set-up.js';
import { PLUGIN_DIR } from './helpers.js';
import {
  loadMod, engine, isPassed, allText, buttonsOf, inputsOf, textLinesOf, result, errorResult, press, fire, pause, drawWith, AGENT_TOOL,
} from './mod-engine.js';

const PANE = 'heyfleet-panel';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const NOT_SET_UP = `not set up: Heyfleet is not set up for Claude yet; ask your agent to set it up (agents: follow ${AGENT_SETUP_URL} only if the user asks)`;
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';
const CODE_ME = 'A'.repeat(52);
const CODE_F = 'B'.repeat(52);
const CODE_A = 'C'.repeat(52);
const SINCE = Date.UTC(2026, 11, 25, 9, 0);
const J1 = '0123456789abcdef0123456789abcdef';
const J2 = 'fedcba9876543210fedcba9876543210';
const FOREIGN = ['mcp__other_heyfleet_tools__log', 'mcp__heyfleet__log', 'mcp__plugin_heyfleet_heyfleet_x__log', 'mcp__plugin_other_heyfleet__whoami'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));

// What panel_state answers: chat 1 holds kq/home; one friend; one entry of
// "added you".
function stateOf(over = {}) {
  return {
    app: 'claude-code',
    address: 'owner/mac-a/claude-code',
    connected: true,
    problem: null,
    code: CODE_ME,
    codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: CODE_F, state: 'friend', jobs: 'ask' }],
    addedYou: [{ address: 'owner/mac-c/copilot', account: 'owner@example.com', received: SINCE - 60_000, code: CODE_A }],
    mailboxes: [
      { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false, press: false },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ],
    atOnceLine: AT_ONCE_LINE,
    pressOn: false,
    ...over,
  };
}
const waits = (id, over = {}) => ({
  id, state: 'waits', from: 'owner/mac-b/codex/alpha', app: 'Codex', machine: 'mac-b', text: `job ${id.slice(0, 4)}`,
  said: 'This job waits for you.', start: null, startAt: null, ended: null, endedAt: null, line: AT_ONCE_LINE, ...over,
});
const STARTED = { state: 'started', start: 'press', startAt: SINCE, said: 'Started by a press of Start' };

// What a panel change does to the state, as friends would.
function model(args, panel) {
  const next = clone(panel);
  if (args.action === 'jobs') next.friends = next.friends.map((f) => (f.code === args.code ? { ...f, jobs: args.start } : f));
  if (args.action === 'remove') next.friends = next.friends.filter((f) => f.code !== args.code);
  if (args.action === 'add') {
    const entry = next.addedYou.find((a) => a.code === args.code);
    next.addedYou = next.addedYou.filter((a) => a.code !== args.code);
    if (entry) next.friends.push({ address: entry.address, account: entry.account, code: entry.code, state: 'friend', jobs: 'ask' });
  }
  return { next, answer: { result: { status: 'ok', text: `done: ${args.action}` }, state: next } };
}

// A stand-in tool server. mode: 'ok', 'reject' (the call fails), 'unknown'
// (isError "unknown tool", as a server that lists no tools), 'not-set-up'.
// hold[tool]: how many of the next calls of that tool are held back; each held
// call answers what held when it was asked, once released.
function stub({ panel = stateOf(), jobs = {} } = {}) {
  const srv = {
    panel,
    jobs: clone(jobs),
    mode: 'ok',
    hold: {},
    held: [],
    onChange: null,
    async answer(tool, args = {}) {
      if (srv.mode === 'reject') throw new Error('no such server');
      if (srv.mode === 'unknown') return errorResult('unknown tool');
      let out;
      if (tool === 'panel_state') {
        out = srv.mode === 'not-set-up' ? errorResult(NOT_SET_UP) : result(clone(srv.panel));
      } else if (tool === 'panel_change') {
        const { next, answer } = (srv.onChange ?? model)(args, srv.panel);
        srv.panel = next;
        out = { content: [{ type: 'text', text: answer.result.text }], structuredContent: answer };
      } else if (tool === 'choice_state') {
        out = result(clone(srv.jobs[args.id] ?? { id: args.id, state: 'none', said: 'No such job here.' }));
      } else if (tool === 'choice_press') {
        const job = srv.jobs[args.id];
        if (job && job.state === 'waits') {
          srv.jobs[args.id] = args.choice === 'do-not'
            ? { ...job, state: 'ended', ended: 'refused', start: 'none', said: 'Ended: you said no' }
            : { ...job, ...STARTED };
        }
        out = result(clone(srv.jobs[args.id] ?? { id: args.id, state: 'none', said: 'No such job here.' }));
      } else {
        throw new Error(`unexpected tool ${tool}`);
      }
      if ((srv.hold[tool] ?? 0) > 0) {
        srv.hold[tool] -= 1;
        return new Promise((resolve) => srv.held.push({ tool, args, release: () => resolve(out) }));
      }
      return out;
    },
    release(tool) {
      const i = srv.held.findIndex((h) => h.tool === tool);
      assert.ok(i >= 0, `a held ${tool}`);
      const [h] = srv.held.splice(i, 1);
      h.release();
    },
    releaseAll() {
      for (const h of srv.held.splice(0)) h.release();
    },
  };
  return srv;
}

const BAND = { hasSurvey: false, isWorking: false };
const above = (en, s, props = {}) => en.settled(s, 'AbovePrompt', { ...BAND, ...props });
const pane = async (en, s) => {
  await above(en, s);
  return en.settled(s, 'Pane', {}, { requestId: PANE });
};
const hasButton = (tree) => Object.hasOwn(buttonsOf(tree), 'heyfleet');
const row = (id, toolUseId = `toolu_${id.slice(0, 6)}`, tool = AGENT_TOOL('show_choice')) =>
  ({ tool_use_id: toolUseId, tool, input: { id }, isRunning: false, isErrored: false });
const group = (calls) => ({ calls, isExpanded: false, isActive: false });
const choiceKeys = (tree) => Object.keys(buttonsOf(tree)).filter((k) => ['start', 'do-not', 'always'].includes(k));
const friendControls = (tree) => Object.keys(buttonsOf(tree)).filter((k) => /^(ask|at-once|remove|add):/.test(k));
const statesAsked = (s, id) => s.callsOf('choice_state').filter((c) => c.args?.id === id).length;
// Waits (at most 1 s) until no more than `n` calls are in flight in session s:
// the held ones.
async function untilOnly(s, n) {
  const deadline = Date.now() + 1000;
  while (s.pending > n && Date.now() < deadline) await pause(5);
  await pause(10);
}
const FRESH_MS = 2000; // as the mod exports it (checked in the test of the exports)
const record = (name) => [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_r', name, input: {} }] }];

// ============================================================ the new exports

test('mod.js: TOOL_PREFIX is mcp__plugin_<plugin.json name>_<.mcp.json key>__; FRESH_MS 2000, LOOK_RETRY_MS 1000, LOOK_RETRIES 3', async () => {
  const mod = await loadMod();
  const plugin = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8'));
  const [key] = Object.keys(JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '.mcp.json'), 'utf8')).mcpServers);
  assert.equal(mod.TOOL_PREFIX, `mcp__plugin_${plugin.name}_${key}__`);
  assert.equal(mod.TOOL_PREFIX, 'mcp__plugin_heyfleet_heyfleet__');
  assert.equal(mod.FRESH_MS, 2000);
  assert.equal(mod.LOOK_RETRY_MS, 1000);
  assert.equal(mod.LOOK_RETRIES, 3);
});

// ============================================================ finding 4: only this plugin's tools

test('finding 4: a call of another server\'s tool in the record of a chat with no name brings up no button', async () => {
  for (const name of FOREIGN) {
    const srv = stub();
    const en = await engine({ answer: srv.answer });
    const s = en.session({ id: C2, messages: record(name) });
    const drawn = await above(en, s);
    assert.ok(isPassed(drawn), `${name}: the band passes`);
    assert.ok(!hasButton(drawn), `${name}: no button`);
  }
});

test('finding 4: a live tool.call of another server\'s tool brings up no button and asks nothing again; one of this plugin\'s tools does, and asks panel_state once', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C2 });
  assert.ok(!hasButton(await above(en, s)), 'set-up: no button');
  await en.settled(s, 'ToolUse', row(J1));
  const panels = s.callsOf('panel_state').length;
  const choices = s.callsOf('choice_state').length;
  for (const name of FOREIGN) {
    const out = await en.toolCall(s, name, { action: 'list' });
    assert.ok(isPassed(out), `${name}: the call passes`);
    const band = await en.render(s, 'AbovePrompt', BAND);
    await en.render(s, 'ToolUse', row(J1));
    await pause(20);
    assert.ok(!hasButton(band), `${name}: no button`);
  }
  assert.equal(s.callsOf('panel_state').length, panels, 'no panel_state after another server\'s tool');
  assert.equal(s.callsOf('choice_state').length, choices, 'no choice_state after another server\'s tool');
  await en.toolCall(s, AGENT_TOOL('log'));
  await en.render(s, 'AbovePrompt', BAND);
  await en.idle(s);
  assert.equal(s.callsOf('panel_state').length, panels + 1, 'one panel_state after this plugin\'s tool');
  assert.ok(hasButton(await above(en, s)), 'the button after this plugin\'s tool');
});

test('finding 4: a show_choice row or group of another server whose name holds heyfleet passes unchanged, also when the mod is on', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  assert.ok(hasButton(await above(en, s)), 'set-up: the mod is on in this chat');
  for (const tool of ['mcp__other_heyfleet_tools__show_choice', 'mcp__heyfleet__show_choice', 'mcp__plugin_heyfleet_heyfleet_x__show_choice']) {
    const props = row(J1, 'toolu_f', tool);
    const drawn = await en.settled(s, 'ToolUse', props);
    assert.ok(isPassed(drawn), `${tool}: the row passes`);
    assert.deepEqual(drawn.e.props, props);
    const g = group([{ tool_use_id: 'toolu_f', tool, input: { id: J1 }, isRunning: false }]);
    const folded = await en.settled(s, 'ToolGroup', g);
    assert.ok(isPassed(folded), `${tool}: the group passes`);
    assert.equal(folded.e.props.isExpanded, false, `${tool}: the group stays folded`);
  }
});

// ============================================================ finding 6: only when on

// Draws each component a few times, with a call of this plugin's tool between,
// and checks that each passes with the very e it got.
async function passesExactly(en, s) {
  const components = [
    ['AbovePrompt', BAND, undefined],
    ['Pane', {}, PANE],
    ['ToolGroup', group([{ tool_use_id: 'toolu_g', tool: AGENT_TOOL('show_choice'), input: { id: J1 }, isRunning: false }]), undefined],
    ['ToolUse', row(J1), undefined],
  ];
  for (let round = 0; round < 4; round += 1) {
    if (round === 2) await en.toolCall(s, AGENT_TOOL('send'), { body: 'hi' });
    for (const [component, props, requestId] of components) {
      const copy = clone(props);
      const { e, out } = await drawWith(en, s, component, props, { requestId });
      assert.ok(isPassed(out), `${component} (round ${round}): passes`);
      assert.equal(out.e, e, `${component} (round ${round}): with the same e`);
      assert.deepEqual(out.e.props, copy, `${component} (round ${round}): unchanged`);
    }
    await pause(60);
  }
}

test('finding 6: on the command line every component passes exactly as it came, and nothing is called', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1, env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, messages: record(AGENT_TOOL('whoami')) });
  await passesExactly(en, s);
  assert.deepEqual(s.calls, []);
});

for (const [label, env, mode] of [
  ['the desktop entry point with panel_state rejected', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, 'reject'],
  ['the desktop entry point with panel_state answering isError "unknown tool"', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, 'unknown'],
  ['the desktop entry point in an Orca chat, with every call rejected', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_AGENT_SESSION_ID: 'orca-session-1' }, 'reject'],
]) {
  test(`finding 6: ${label}: every component passes exactly as it came (a show_choice group stays folded, its row is not replaced)`, async () => {
    const srv = stub({ jobs: { [J1]: waits(J1) } });
    srv.mode = mode;
    const en = await engine({ answer: srv.answer });
    const s = en.session({ id: C1, messages: record(AGENT_TOOL('whoami')) });
    await passesExactly(en, s);
    assert.equal(s.callsOf('choice_state').length, 0, 'no choice_state while the server is not there');
  });
}

test('finding 6: when on, the show_choice row keeps the agent\'s call and draws the choice below it: a Box whose first child is what next(e) gave', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s);
  const props = row(J1);
  let drawn;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    drawn = await drawWith(en, s, 'ToolUse', props);
    if (!isPassed(drawn.out) && choiceKeys(drawn.out).length === 3) break;
    await pause(10);
  }
  const { e, out } = drawn;
  assert.equal(out?.type, 'Box', `a Box: ${JSON.stringify(out)?.slice(0, 200)}`);
  const children = [out.props.children].flat();
  assert.ok(isPassed(children[0]), 'the first child is what next(e) gave');
  assert.equal(children[0].e, e, 'next got the same e');
  const below = children.slice(1);
  const text = allText(below);
  for (const part of ['job 0123', 'Codex', 'mac-b', 'owner/mac-b/codex/alpha', 'This job waits for you.', AT_ONCE_LINE]) assert.ok(text.includes(part), `below the call: ${part}\n${text}`);
  assert.deepEqual(choiceKeys(below).sort(), ['always', 'do-not', 'start']);
});

// ============================================================ finding 5: a failed first lookup

test('finding 5: after a failed first panel_state, a drawing sooner than LOOK_RETRY_MS asks nothing; one later asks again and shows the button', async () => {
  const mod = await loadMod();
  const srv = stub();
  srv.mode = 'reject';
  const en = await engine({ mod, answer: srv.answer });
  const s = en.session({ id: C1, messages: record(AGENT_TOOL('whoami')) });
  assert.ok(isPassed(await en.render(s, 'AbovePrompt', BAND)));
  await en.idle(s);
  const failedAt = Date.now();
  assert.equal(s.callsOf('panel_state').length, 1, 'the first lookup');
  srv.mode = 'ok';
  while (Date.now() - failedAt < mod.LOOK_RETRY_MS / 3) {
    const band = await en.render(s, 'AbovePrompt', BAND);
    assert.ok(!hasButton(band));
    await pause(20);
  }
  assert.equal(s.callsOf('panel_state').length, 1, 'nothing asked sooner than LOOK_RETRY_MS after the failure');
  await sleep(mod.LOOK_RETRY_MS - (Date.now() - failedAt) + 150);
  const drawn = await above(en, s);
  assert.ok(s.callsOf('panel_state').length >= 2, 'asked again');
  assert.ok(hasButton(drawn), 'the button once the server answers');
});

test('finding 5: a server that keeps failing is asked by drawings at most 1 + LOOK_RETRIES times; a call of this plugin\'s tool still asks once after it', async () => {
  const mod = await loadMod();
  const srv = stub();
  srv.mode = 'reject';
  const en = await engine({ mod, answer: srv.answer });
  const s = en.session({ id: C1, messages: record(AGENT_TOOL('whoami')) });
  const until = Date.now() + (mod.LOOK_RETRIES + 1) * mod.LOOK_RETRY_MS + 1500;
  while (Date.now() < until) {
    assert.ok(isPassed(await en.render(s, 'AbovePrompt', BAND)));
    await pause(80);
  }
  await en.idle(s);
  const asked = s.callsOf('panel_state').length;
  assert.ok(asked >= 2, `tried again after the failure (${asked})`);
  assert.ok(asked <= 1 + mod.LOOK_RETRIES, `at most 1 + LOOK_RETRIES lookups by drawings (${asked})`);
  // The server comes back; a call of this plugin's tool asks once after it.
  srv.mode = 'ok';
  await en.toolCall(s, AGENT_TOOL('send'), { body: 'hi' });
  await en.render(s, 'AbovePrompt', BAND);
  await en.idle(s);
  assert.equal(s.callsOf('panel_state').length, asked + 1, 'one panel_state after the call');
  assert.ok(hasButton(await above(en, s)), 'the button');
});

// ============================================================ finding 2: the state by job, without a loop

test('finding 2: two rows of the same job drawn at once make one choice_state call; another chat of the module reuses the fresh read', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const other = en.session({ id: C2 });
  await above(en, s);
  await above(en, other);
  await Promise.all([en.render(s, 'ToolUse', row(J1, 'toolu_a')), en.render(s, 'ToolUse', row(J1, 'toolu_b'))]);
  await en.idle(s);
  assert.equal(statesAsked(s, J1), 1, 'one read for both rows');
  const a = await en.settled(s, 'ToolUse', row(J1, 'toolu_a'));
  const b = await en.settled(s, 'ToolUse', row(J1, 'toolu_b'));
  assert.equal(choiceKeys(a).length, 3);
  assert.equal(choiceKeys(b).length, 3);
  const c = await en.settled(other, 'ToolUse', row(J1, 'toolu_c'));
  assert.equal(choiceKeys(c).length, 3, 'the other chat shows the job');
  assert.equal(statesAsked(s, J1) + statesAsked(other, J1), 1, 'the other chat asked nothing: the read is fresh');
});

test('finding 2: after a settled read, 20 drawings within FRESH_MS make no further choice_state call and ask no redraw (no loop)', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s);
  await en.settled(s, 'ToolUse', row(J1));
  const asked = statesAsked(s, J1);
  const redraws = s.invalidated;
  const started = Date.now();
  for (let i = 0; i < 20; i += 1) {
    await en.render(s, 'ToolUse', row(J1));
    await pause(5);
  }
  assert.ok(Date.now() - started < 1500, 'set-up: the drawings stayed within FRESH_MS');
  assert.equal(statesAsked(s, J1), asked, 'no further read');
  assert.equal(s.invalidated, redraws, 'no further redraw asked');
});

test('finding 2: a change behind the mod\'s back shows at a drawing more than FRESH_MS later', async () => {
  const mod = await loadMod();
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ mod, answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s);
  assert.equal(choiceKeys(await en.settled(s, 'ToolUse', row(J1))).length, 3, 'set-up: waits');
  srv.jobs[J1] = waits(J1, { state: 'started', start: 'word', startAt: SINCE, said: 'Started, because you said so in the chat' });
  await sleep(mod.FRESH_MS + 300);
  const drawn = await en.settled(s, 'ToolUse', row(J1));
  assert.deepEqual(choiceKeys(drawn), [], 'no buttons');
  assert.ok(allText(drawn).includes('Started, because you said so in the chat'), allText(drawn));
});

test('finding 2: after a press on one job, the other job is read again and the pane asks panel_state again', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1), [J2]: waits(J2) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  await pane(en, s);
  const one = await en.settled(s, 'ToolUse', row(J1));
  await en.settled(s, 'ToolUse', row(J2));
  const asked2 = statesAsked(s, J2);
  const panels = s.callsOf('panel_state').length;
  await press(en, s, buttonsOf(one).start);
  await en.settled(s, 'ToolUse', row(J2));
  await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.ok(statesAsked(s, J2) > asked2, 'the other job is read again');
  assert.ok(s.callsOf('panel_state').length > panels, 'the pane asks again');
});

test('finding 2: after a change in the pane, every job is read again', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1), [J2]: waits(J2) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  await en.settled(s, 'ToolUse', row(J1));
  await en.settled(s, 'ToolUse', row(J2));
  const asked = [statesAsked(s, J1), statesAsked(s, J2)];
  await press(en, s, buttonsOf(drawn)[`at-once:${CODE_F}`]);
  await en.settled(s, 'ToolUse', row(J1));
  await en.settled(s, 'ToolUse', row(J2));
  assert.ok(statesAsked(s, J1) > asked[0], 'job 1 read again');
  assert.ok(statesAsked(s, J2) > asked[1], 'job 2 read again');
});

// ============================================================ finding 3: the pane's requests in order

test('finding 3: one change at a time: while a panel_change is in flight, another change press calls nothing', async () => {
  const srv = stub();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  srv.hold.panel_change = 1;
  fire(buttonsOf(drawn)[`at-once:${CODE_F}`]);
  await pause();
  assert.equal(s.callsOf('panel_change').length, 1, 'set-up: one change in flight');
  const during = await en.render(s, 'Pane', {}, { requestId: PANE });
  for (const tree of [drawn, during]) {
    for (const key of [`ask:${CODE_F}`, `remove:${CODE_F}`, `add:${CODE_A}`]) {
      const b = buttonsOf(tree)[key];
      if (b) fire(b);
    }
    const input = inputsOf(tree)['add-code'];
    if (input) input.onSubmit(CODE_A, {})?.catch?.(() => {});
  }
  await pause();
  assert.equal(s.callsOf('panel_change').length, 1, 'no second change while one runs');
  srv.release('panel_change');
  await en.idle(s);
  assert.equal(s.callsOf('panel_change').length, 1, 'the presses during the change were not kept for later');
});

test('finding 3: a refresh asked while a change runs (Refresh, a tool.call, a choice press) waits and runs once after the change', async () => {
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  const choice = await en.settled(s, 'ToolUse', row(J1));
  const before = s.callsOf('panel_state').length;
  srv.hold.panel_change = 1;
  fire(buttonsOf(drawn)[`at-once:${CODE_F}`]);
  await pause();
  fire(buttonsOf(drawn).refresh);
  await en.toolCall(s, AGENT_TOOL('friends'), { action: 'list' });
  fire(buttonsOf(choice).start);
  await pause(80);
  assert.equal(s.callsOf('choice_press').length, 1, 'set-up: the choice press went through');
  assert.equal(s.callsOf('panel_state').length, before, 'no panel_state while the change runs');
  srv.release('panel_change');
  await en.idle(s);
  await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.equal(s.callsOf('panel_state').length, before + 1, 'one panel_state after the change');
});

test('finding 3: a panel_state that started before a change and answers after it does not undo the change\'s state', async () => {
  const srv = stub();
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  assert.ok(buttonsOf(drawn)[`add:${CODE_A}`], 'set-up: copilot added this app');
  srv.hold.panel_state = 1;
  fire(buttonsOf(drawn).refresh);
  await pause();
  assert.equal(srv.held.length, 1, 'set-up: a refresh in flight, with the old state');
  // The change, without waiting for the held refresh (press() would wait up
  // to 2 s for it, and the drawing would grow old meanwhile).
  fire(buttonsOf(drawn)[`add:${CODE_A}`]);
  await untilOnly(s, 1);
  assert.equal(s.callsOf('panel_change').length, 1, 'set-up: the change was made');
  assert.equal(srv.panel.friends.some((f) => f.code === CODE_A), true, 'set-up: the server holds the new friend');
  srv.release('panel_state');
  const released = Date.now();
  await en.idle(s);
  // Each drawing right after the late reply, well inside FRESH_MS, so that no
  // read made because the pane grew old can hide a reply drawn late.
  for (let i = 0; i < 5; i += 1) {
    const after = await en.render(s, 'Pane', {}, { requestId: PANE });
    assert.ok(buttonsOf(after)[`remove:${CODE_A}`], `drawing ${i}: the friend added by the change is shown: ${Object.keys(buttonsOf(after))}`);
    assert.ok(!buttonsOf(after)[`add:${CODE_A}`], `drawing ${i}: the old reply did not bring back "added you"`);
    await pause(20);
  }
  assert.ok(Date.now() - released < FRESH_MS / 2, 'set-up: the drawings stayed well inside FRESH_MS');
});

test('finding 3: a change made whose answer has no state shows its result and that the panel could not be refreshed, with no friend controls until the next panel_state answers', async () => {
  const srv = stub();
  srv.onChange = (args, panel) => ({
    next: model(args, panel).next,
    answer: { result: { status: 'removed', text: 'REMOVED-TEXT' }, state: null, stateError: 'disk trouble' },
  });
  const en = await engine({ answer: srv.answer });
  const s = en.session({ id: C1 });
  const drawn = await pane(en, s);
  srv.hold.panel_state = Infinity;
  await press(en, s, buttonsOf(drawn)[`remove:${CODE_F}`]);
  await pause(60);
  const shown = await en.render(s, 'Pane', {}, { requestId: PANE });
  await pause(60);
  const again = await en.render(s, 'Pane', {}, { requestId: PANE });
  for (const tree of [shown, again]) {
    const lines = textLinesOf(tree).join('\n');
    assert.ok(allText(tree).includes('REMOVED-TEXT'), `the result text:\n${allText(tree)}`);
    assert.match(lines, /could not be refreshed/i, 'says that the panel could not be refreshed');
    assert.deepEqual(friendControls(tree), [], 'no friend controls');
  }
  srv.hold.panel_state = 0;
  srv.releaseAll();
  await en.idle(s);
  const refresh = buttonsOf(again).refresh ?? buttonsOf(drawn).refresh;
  await press(en, s, refresh);
  const back = await en.settled(s, 'Pane', {}, { requestId: PANE });
  assert.ok(buttonsOf(back)[`add:${CODE_A}`], `the controls are back once panel_state answers: ${Object.keys(buttonsOf(back))}`);
});

test('finding 3: a choice_state read that started before a press and answers after it does not undo the state the press answered', async () => {
  const mod = await loadMod();
  const srv = stub({ jobs: { [J1]: waits(J1) } });
  const en = await engine({ mod, answer: srv.answer });
  const s = en.session({ id: C1 });
  await above(en, s);
  const old = await en.settled(s, 'ToolUse', row(J1));
  assert.equal(choiceKeys(old).length, 3, 'set-up: waits');
  await sleep(mod.FRESH_MS + 200);
  srv.hold.choice_state = 1;
  await en.render(s, 'ToolUse', row(J1));
  await pause();
  assert.equal(srv.held.length, 1, 'set-up: a read in flight, with the old state');
  // The press, without waiting for the held read (press() would wait up to
  // 2 s for it, and the press's answer would grow old meanwhile).
  fire(buttonsOf(old).start);
  await untilOnly(s, 1);
  assert.equal(s.callsOf('choice_press').length, 1, 'set-up: the press was sent');
  assert.equal(srv.jobs[J1].state, 'started', 'set-up: the press started the job');
  srv.release('choice_state');
  const released = Date.now();
  await en.idle(s);
  // Each drawing right after the late reply, well inside FRESH_MS.
  for (let i = 0; i < 5; i += 1) {
    const drawn = await en.render(s, 'ToolUse', row(J1));
    assert.deepEqual(choiceKeys(drawn), [], `drawing ${i}: no buttons`);
    assert.ok(allText(drawn).includes('Started by a press of Start'), `drawing ${i}: ${allText(drawn)}`);
    await pause(20);
  }
  assert.ok(Date.now() - released < mod.FRESH_MS / 2, 'set-up: the drawings stayed well inside FRESH_MS');
});
