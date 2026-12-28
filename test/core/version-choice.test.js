// Job choice display of the sender's Heyfleet version across choice_state and
// the MCP App page (core/views.js choicePageFor for codex, orca, antigravity,
// and copilot).
// Spec: chat-views "The choice in the chat that got a job"; message-delivery
// "Every message shows the Heyfleet version of the other side".
// Zero real timers: the MCP App page script is driven deterministically via
// setImmediate and event callbacks, with no setTimeout polling.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as directory from '../../core/directory.js';
import * as friends from '../../core/friends.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { choicePageFor } from '../../core/views.js';
import { setChat } from '../../core/chats.js';
import {
  A, B, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ADDRESS, SUBSCRIPTION,
  certs, mid, notice, setup, fakePubSub,
} from './helpers/messages.js';
import { befriendOn, clearOutbox } from './helpers/peers.js';
import { jobFrom } from './helpers/ends.js';
import { scriptsOf } from './helpers/choice-page.js';

const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const MCP_APP_HARNESSES = ['codex', 'orca', 'antigravity', 'copilot'];

function makeChoiceHarness(t, prefix = 'ver-choice-') {
  const ctx = setup(t, { prefix });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  const made = directory.makeCard({ identity: B, address: ADDRESS.get(B), account: ACCOUNT_B, now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  directory.storeCard(ctx.store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const time = { now: NOW };
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    clock: () => time.now,
    choice: true,
    kick: () => {},
    wait: async () => ({ status: 'timeout' }),
  });

  const deliver = (batch, now = time.now) =>
    receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });

  async function receiveAndReadJob({ n, attr, body = 'run the checks', legacyNull = false } = {}) {
    const job = jobFrom({ from: B, to: A, id: mid(n), body, created: NOW - SECOND, expires: NOW + DAY });
    if (attr !== undefined) job.pulled.attributes.heyfleet = attr;
    const res = await deliver([job.pulled], NOW);
    assert.equal(res.results[0].result, 'stored');
    if (legacyNull) {
      ctx.store.db.prepare('UPDATE messages SET sender_version = NULL WHERE message_id = ?').run(job.idHex);
    }
    const read = await tools.inbox({ id: job.idHex }, { chat: 'chat-kq' });
    assert.equal(read.status, 'ok');
    return job.idHex;
  }

  return { ...ctx, time, tools, deliver, receiveAndReadJob };
}

// Deterministic, zero-timer MCP App host for choicePageFor(harness).
// Resolves as soon as choice_state has been answered and the page posts its
// post-draw ui/notifications/size-changed message.
function renderChoicePage({ html, jobId, onChoiceState }) {
  const scripts = scriptsOf(html);
  assert.equal(scripts.length, 1, 'choice page has one inline script');
  const els = {};
  for (const id of ['from', 'text', 'said', 'line', 'buttons', 'start', 'do-not', 'always', 'retry']) {
    els[id] = { id, textContent: '', hidden: false, disabled: false, onclick: null };
  }
  const listeners = [];
  let stateAnswered = false;
  let resolveDrawn;
  let rejectDrawn;
  const drawnPromise = new Promise((resolve, reject) => {
    resolveDrawn = resolve;
    rejectDrawn = reject;
  });

  const deliver = (data) => {
    setImmediate(() => {
      const payload = JSON.parse(JSON.stringify(data));
      for (const fn of [...listeners]) fn({ source: parent, data: payload, origin: 'null' });
    });
  };

  const parent = {
    postMessage(raw) {
      const m = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (m?.jsonrpc !== '2.0') return;
      if (m.method === 'ui/initialize') {
        deliver({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test', version: '1' }, hostCapabilities: {}, hostContext: {} } });
        return;
      }
      if (m.method === 'ui/notifications/initialized') {
        deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { id: jobId } } });
        return;
      }
      if (m.method === 'tools/call' && m.params?.name === 'choice_state') {
        Promise.resolve(onChoiceState(m.params.arguments)).then(
          (choice) => {
            stateAnswered = true;
            deliver({
              jsonrpc: '2.0',
              id: m.id,
              result: { content: [{ type: 'text', text: JSON.stringify(choice) }], structuredContent: choice },
            });
          },
          (err) => rejectDrawn(err),
        );
        return;
      }
      if (m.method === 'ui/notifications/size-changed' && stateAnswered) {
        resolveDrawn(els);
      }
    },
  };

  const ctx = {
    parent,
    document: {
      getElementById: (id) => els[id] ?? null,
      documentElement: { scrollWidth: 480, scrollHeight: 320 },
    },
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
    removeEventListener() {},
    console,
    queueMicrotask,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(scripts[0].code, ctx, { filename: 'choice-page-test.js' });
  return drawnPromise;
}

// ------------------------------------------------------------ choice_state

test('choice_state returns senderVersion and senderVersionState for known, absent/malformed, legacy NULL, started/ended, and state: none', T, async (t) => {
  const h = makeChoiceHarness(t, 'ver-choice-state-');

  // 1. Known valid version.
  const knownId = await h.receiveAndReadJob({ n: 0x11, attr: '0.7.0' });
  const known = (await h.tools.choice_state({ id: knownId })).choice;
  assert.equal(known.state, 'waits');
  assert.equal(known.senderVersion, '0.7.0');
  assert.equal(known.senderVersionState, 'known');

  // 2. Absent attribute.
  const absentId = await h.receiveAndReadJob({ n: 0x12, attr: undefined });
  const absent = (await h.tools.choice_state({ id: absentId })).choice;
  assert.equal(absent.state, 'waits');
  assert.equal(absent.senderVersion, null);
  assert.equal(absent.senderVersionState, 'none');

  // 3. Malformed / word-like attribute (no leak).
  const badId = await h.receiveAndReadJob({ n: 0x13, attr: '1.2.3-verified' });
  const badRes = await h.tools.choice_state({ id: badId });
  assert.equal(badRes.choice.state, 'waits');
  assert.equal(badRes.choice.senderVersion, null);
  assert.equal(badRes.choice.senderVersionState, 'none');
  assert.ok(!badRes.text.includes('1.2.3-verified'), `rejected attribute must not leak in choice_state: ${badRes.text}`);

  // 4. Legacy pre-update row (messages.sender_version IS NULL).
  const legacyId = await h.receiveAndReadJob({ n: 0x14, attr: '0.7.0', legacyNull: true });
  const legacy = (await h.tools.choice_state({ id: legacyId })).choice;
  assert.equal(legacy.state, 'waits');
  assert.equal(legacy.senderVersion, null);
  assert.equal(legacy.senderVersionState, 'unrecorded');

  // 5. Started and ended jobs retain senderVersion and senderVersionState.
  await h.tools.choice_press({ id: knownId, choice: 'start' });
  const started = (await h.tools.choice_state({ id: knownId })).choice;
  assert.equal(started.state, 'started');
  assert.equal(started.senderVersion, '0.7.0');
  assert.equal(started.senderVersionState, 'known');

  await h.tools.choice_press({ id: absentId, choice: 'do-not' });
  const ended = (await h.tools.choice_state({ id: absentId })).choice;
  assert.equal(ended.state, 'ended');
  assert.equal(ended.senderVersion, null);
  assert.equal(ended.senderVersionState, 'none');

  // 6. state: 'none' for unknown id and for a non-job plain message (which carries 0.7.0 on the wire).
  const unknown = (await h.tools.choice_state({ id: '0'.repeat(32) })).choice;
  assert.equal(unknown.state, 'none');
  assert.equal(Object.hasOwn(unknown, 'senderVersion'), true);
  assert.equal(Object.hasOwn(unknown, 'senderVersionState'), true);
  assert.equal(unknown.senderVersion, null);
  assert.ok(unknown.senderVersionState === 'none' || unknown.senderVersionState === null, `state none: ${unknown.senderVersionState}`);

  const plain = notice({
    n: 0x15, from: B, wake: true, body: 'not a job', created: NOW, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  plain.pulled.attributes.heyfleet = '0.7.0';
  await h.deliver([plain.pulled], NOW);
  await h.tools.inbox({ id: plain.idHex }, { chat: 'chat-kq' });
  const nonJob = (await h.tools.choice_state({ id: plain.idHex })).choice;
  assert.equal(nonJob.state, 'none');
  assert.equal(Object.hasOwn(nonJob, 'senderVersion'), true);
  assert.equal(Object.hasOwn(nonJob, 'senderVersionState'), true);
  assert.equal(nonJob.senderVersion, null);
  assert.ok(nonJob.senderVersionState === 'none' || nonJob.senderVersionState === null, `non-job must not leak version: ${nonJob.senderVersionState}`);
});

// ------------------------------------------------------------ MCP App page (core/views.js choicePageFor)

test('MCP App choicePageFor renders sender version suffix in From line for codex, orca, antigravity and copilot (known, none, unrecorded, and empty on state: none)', T, async (t) => {
  const h = makeChoiceHarness(t, 'ver-choice-page-');
  const knownId = await h.receiveAndReadJob({ n: 0x21, attr: '0.7.0' });
  const absentId = await h.receiveAndReadJob({ n: 0x22, attr: undefined });
  const badId = await h.receiveAndReadJob({ n: 0x23, attr: '1.2.3-verified' });
  const legacyId = await h.receiveAndReadJob({ n: 0x24, attr: '0.7.0', legacyNull: true });
  const missingId = 'f'.repeat(32);

  const cases = [
    [knownId, `From Codex on mac-b (${FROM_B}) · Heyfleet 0.7.0 (unverified)`],
    [absentId, `From Codex on mac-b (${FROM_B}) · Heyfleet: no valid version received`],
    [badId, `From Codex on mac-b (${FROM_B}) · Heyfleet: no valid version received`],
    [legacyId, `From Codex on mac-b (${FROM_B}) · Heyfleet version not recorded`],
    [missingId, ''],
  ];

  for (const harness of MCP_APP_HARNESSES) {
    const html = choicePageFor(harness);
    for (const [jobId, expectedFrom] of cases) {
      const els = await renderChoicePage({
        html,
        jobId,
        onChoiceState: async ({ id }) => (await h.tools.choice_state({ id })).choice,
      });
      assert.equal(els.from.textContent, expectedFrom, `${harness} (${jobId}): From line`);
      assert.ok(!els.from.textContent.includes('1.2.3-verified'), `${harness}: rejected attribute must not appear`);
    }
  }
});
