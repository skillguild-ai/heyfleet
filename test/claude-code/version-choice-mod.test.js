// Claude Code mod (plugins/claude-code/hooks/mod.js) choice From line with the
// sender's Heyfleet version across all three states (known, none, unrecorded)
// and empty on state: 'none'.
// Spec: chat-views "The choice in the chat that got a job"; message-delivery
// "Every message shows the Heyfleet version of the other side".
// Zero real timers: uses en.render directly with clock.after stubbed out.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as directory from '../../core/directory.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { engine, result, allText, textLinesOf, AGENT_TOOL } from './mod-engine.js';
import {
  A, B, NOW, SECOND, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ADDRESS, SUBSCRIPTION,
  certs, mid, setup, fakePubSub,
} from '../core/helpers/messages.js';
import { befriendOn, clearOutbox } from '../core/helpers/peers.js';
import { jobFrom } from '../core/helpers/ends.js';

const T = { timeout: 30_000 };
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

function panelState() {
  return {
    app: 'claude-code',
    address: ADDRESS.get(A),
    connected: true,
    problem: null,
    code: 'A'.repeat(52),
    codeProblem: null,
    friends: [],
    addedYou: [],
    mailboxes: [{ bot: 'kq', name: 'home', chat: C1, since: NOW - HOUR, fallback: false, press: false }],
    atOnceLine: AT_ONCE_LINE,
    pressOn: false,
  };
}

// Renders ToolUse for show_choice deterministically with zero setTimeout/sleep.
async function renderModChoice(choiceAnswer, jobId) {
  const en = await engine({
    answer: async (tool, args) => {
      if (tool === 'panel_state') return result(panelState());
      if (tool === 'choice_state') return result(await choiceAnswer(args));
      throw new Error(`unexpected tool ${tool}`);
    },
  });
  const s = en.session({ id: C1 });
  // Ensure within() never creates a real setTimeout handle.
  s.$.clock.after = () => ({ cancel() {} });

  // AbovePrompt turns the mod on once panel_state answers.
  await en.render(s, 'AbovePrompt', { hasSurvey: false, isWorking: false });
  const tree = await en.render(s, 'ToolUse', {
    tool_use_id: 'toolu_ver',
    tool: AGENT_TOOL('show_choice'),
    input: { id: jobId },
    isRunning: false,
    isErrored: false,
  });
  assert.equal(s.pending, 0, 'all mod calls settled without timers');
  return tree;
}

test('Claude Code mod appends sender Heyfleet version suffix to From line for known, none, and unrecorded states, and omits it on state: none', T, async () => {
  const baseChoice = {
    id: '0123456789abcdef0123456789abcdef',
    state: 'waits',
    from: FROM_B,
    app: 'Codex',
    machine: 'mac-b',
    text: 'run the checks',
    start: null,
    startAt: null,
    ended: null,
    endedAt: null,
    said: 'This job waits for your answer.',
    line: AT_ONCE_LINE,
  };

  const cases = [
    ['known', { ...baseChoice, senderVersion: '0.7.0', senderVersionState: 'known' }, `From Codex on mac-b (${FROM_B}) · Heyfleet 0.7.0 (unverified)`],
    ['none', { ...baseChoice, senderVersion: null, senderVersionState: 'none' }, `From Codex on mac-b (${FROM_B}) · Heyfleet: no valid version received`],
    ['unrecorded', { ...baseChoice, senderVersion: null, senderVersionState: 'unrecorded' }, `From Codex on mac-b (${FROM_B}) · Heyfleet version not recorded`],
  ];

  for (const [label, choice, wantFrom] of cases) {
    const tree = await renderModChoice(() => choice, choice.id);
    const lines = textLinesOf(tree);
    assert.ok(lines.includes(wantFrom), `${label}: expected From line "${wantFrom}" in:\n${lines.join('\n')}`);
  }

  // state: 'none' (app: null) shows no From line and no stray Heyfleet version text.
  const noneChoice = {
    id: 'f'.repeat(32),
    state: 'none',
    from: null,
    app: null,
    machine: null,
    text: null,
    start: null,
    startAt: null,
    ended: null,
    endedAt: null,
    senderVersion: null,
    senderVersionState: 'none',
    said: 'There is no job with this id in the record of this app.',
    line: AT_ONCE_LINE,
  };
  const noneTree = await renderModChoice(() => noneChoice, noneChoice.id);
  const noneText = allText(noneTree);
  assert.doesNotMatch(noneText, /^From /m, `state none has no From line:\n${noneText}`);
  assert.doesNotMatch(noneText, /no valid version received|version not recorded|\(unverified\)/, `state none has no stray version label:\n${noneText}`);
});

test('Claude Code mod wired to real tools.choice_state shows unverified version, absent/malformed without leakage, and legacy unrecorded', T, async (t) => {
  const ctx = setup(t, { prefix: 'ver-mod-real-' });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  const made = directory.makeCard({ identity: B, address: ADDRESS.get(B), account: ACCOUNT_B, now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  directory.storeCard(ctx.store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS.get(A),
    account: ACCOUNT_A,
    clock: () => NOW,
    choice: true,
    kick: () => {},
    wait: async () => ({ status: 'timeout' }),
  });

  async function seedJob(n, attr, legacyNull = false) {
    const job = jobFrom({ from: B, to: A, id: mid(n), body: `mod job ${n}`, created: NOW - SECOND, expires: NOW + DAY });
    if (attr !== undefined) job.pulled.attributes.heyfleet = attr;
    const res = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: NOW, certs });
    assert.equal(res.results[0].result, 'stored');
    if (legacyNull) ctx.store.db.prepare('UPDATE messages SET sender_version = NULL WHERE message_id = ?').run(job.idHex);
    await tools.inbox({ id: job.idHex }, { chat: 'chat-kq' });
    return job.idHex;
  }

  const knownId = await seedJob(0x31, '0.7.0-rc.2');
  const badId = await seedJob(0x32, '1.2.3-verified');
  const legacyId = await seedJob(0x33, '0.7.0', true);

  const askReal = async ({ id }) => (await tools.choice_state({ id })).choice;

  const knownTree = await renderModChoice(askReal, knownId);
  assert.ok(textLinesOf(knownTree).includes(`From Codex on mac-b (${FROM_B}) · Heyfleet 0.7.0-rc.2 (unverified)`));

  const badTree = await renderModChoice(askReal, badId);
  assert.ok(textLinesOf(badTree).includes(`From Codex on mac-b (${FROM_B}) · Heyfleet: no valid version received`));
  assert.ok(!allText(badTree).includes('1.2.3-verified'), 'rejected attribute must not leak in Claude Code mod');

  const legacyTree = await renderModChoice(askReal, legacyId);
  assert.ok(textLinesOf(legacyTree).includes(`From Codex on mac-b (${FROM_B}) · Heyfleet version not recorded`));
});
