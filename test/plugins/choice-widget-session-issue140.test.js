// Distinct widget session ids for choice boxes shown in the same turn
// (2026-12-31): when two jobs wait for the user and the agent calls
// show_choice twice in one turn, an MCP App host deduplicates widgets that
// share (server, resourceUri) unless each tool result carries a distinct
// _meta['openai/widgetSessionId'].
//
// Written from the requirement and the public interfaces:
// - core/mcp.js serveMcp tools/call forwarding of plain-object _meta
// - core/tool-server.js mcpAnswer _meta assignment for ok show_choice results
// - real tool servers (Codex, GitHub Copilot, Orca) over MCP via choice-home.js

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serveMcp } from '../../core/mcp.js';
import { mcpAnswer } from '../../core/tool-server.js';
import { createTools } from '../../core/tools.js';
import { identityReader } from '../../core/identity.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { CHOICE_URI_TEXT, PAGE_MIME_TEXT } from '../core/helpers/choice-page.js';
import { jobHome, readerChat, serve, textOf } from './choice-home.js';

const UNIT_T = { timeout: 15_000 };
const SERVER_T = { timeout: 60_000, skip: SKIP };

const SERVER_INFO = { name: 'heyfleet-test', version: '9.9.9' };
const ID1 = '0123456789abcdef0123456789abcdef';
const ID2 = 'fedcba9876543210fedcba9876543210';
const UNKNOWN_ID = 'f'.repeat(32);

const OTHER = { codex: 'claude-code', copilot: 'codex', orca: 'claude-code' };
const PANEL_HARNESSES = new Set(['codex', 'copilot']);
const MCP_APP_HARNESSES = ['codex', 'copilot', 'orca'];

function startStubMcp(t, tools) {
  const { input, output } = mcpStreams();
  serveMcp({ input, output, server: SERVER_INFO, tools });
  const client = mcpClient(input, output, { timeoutMs: null });
  t.after(() => {
    if (!input.writableEnded) input.end();
  });
  return client;
}

async function readChoicePage(client, where) {
  const reply = await client.request('resources/read', { uri: CHOICE_URI_TEXT });
  assert.equal(reply.error, undefined, `${where}: ${JSON.stringify(reply.error)}`);
  assert.equal(reply.result.contents.length, 1, `${where}: one choice page resource`);
  const [content] = reply.result.contents;
  assert.equal(content.uri, CHOICE_URI_TEXT, where);
  assert.equal(content.mimeType, PAGE_MIME_TEXT, where);
  return content.text;
}

// Sends jobs from `other` to `harness`'s `main` without a real-clock outbox
// deadline: each send awaits the fake outbox drain promise directly and reads
// its result from store.db, then delivers and reads each job so it waits for
// the user.
async function queueWaitingJobs(h, harness, other, bodies) {
  const here = h.me(harness).address;
  const own = h.me(other);
  const there = own.address;
  const store = h.openOf(other);
  let drains = Promise.resolve();
  let drainError = null;
  const drain = () => {
    drains = drains.then(() => h.drain(other)).catch((error) => {
      drainError ??= error;
    });
    return drains;
  };
  const sender = createTools({
    store,
    identity: identityReader(h.dir(other)),
    address: own.address,
    account: own.account,
    robot: own.robot,
    clock: h.now,
    fallback: 'main',
    home: h.home,
    kick: () => {
      drain();
    },
    wait: async (requestId) => {
      await drains;
      if (drainError) throw drainError;
      const row = store.db.prepare('SELECT status, result FROM outbox WHERE request_id = ?').get(requestId);
      if (row?.status === 'done') return { status: 'done', result: JSON.parse(row.result ?? 'null') };
      return { status: 'timeout' };
    },
  });

  const ids = [];
  for (const body of bodies) {
    h.tick();
    const sent = await sender.send({ from: 'alpha', reply_to: `${there}/alpha`, to: `${here}/main`, body, job: true });
    assert.equal(sent.status, 'published', `set-up: ${other} sends a job to ${here}: ${sent.text}`);
    assert.ok(!sent.text.includes('takes no jobs'), `set-up: ${harness} takes jobs as far as ${other} knows: ${sent.text}`);
    const results = await h.deliver(harness);
    assert.ok(results.some((r) => r.kind === 'notice' && r.result === 'stored'), `set-up: ${harness} stores the job: ${JSON.stringify(results)}`);
    ids.push(sent.messageId);
  }

  const reader = h.tools(harness, { mailroom: false });
  const chat = readerChat(harness);
  const named = await reader.whoami({ name: 'main' }, { chat });
  assert.ok(['set', 'same'].includes(named.status), `set-up: ${named.text}`);
  for (const id of ids) {
    const out = await reader.inbox({ id }, { chat });
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
    assert.ok(out.text.startsWith(`[heyfleet notice — job ${id}, `), `set-up: a job: ${out.text.split('\n')[0]}`);
    assert.ok(out.text.split('\n')[1].startsWith('Job waits for your user; do not start it.'), `set-up: it waits: ${out.text}`);
  }
  return { ids, here, there, chat };
}

// ============================================================ core/mcp.js

test('serveMcp tools/call forwards plain-object _meta verbatim beside content, isError and optional structuredContent', UNIT_T, async (t) => {
  const tools = [
    {
      name: 'with_structured_and_meta',
      description: 'Returns structuredContent and _meta.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'choice shown',
        isError: false,
        structuredContent: { id: ID1 },
        _meta: { 'openai/widgetSessionId': `choice:${ID1}`, detail: { nested: true } },
      }),
    },
    {
      name: 'error_with_meta_only',
      description: 'Returns isError true and _meta without structuredContent.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'tool error with meta',
        isError: true,
        _meta: { 'openai/widgetSessionId': `choice:${ID2}` },
      }),
    },
    {
      name: 'empty_plain_meta',
      description: 'Returns an empty plain object _meta.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'empty meta',
        _meta: {},
      }),
    },
    {
      name: 'null_proto_meta',
      description: 'Returns a null-prototype plain object _meta.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'null proto meta',
        _meta: Object.assign(Object.create(null), { 'openai/widgetSessionId': `choice:${ID1}` }),
      }),
    },
  ];

  const client = startStubMcp(t, tools);
  await client.initialize();

  const withStructured = await client.call('with_structured_and_meta', {});
  assert.deepEqual(withStructured, {
    content: [{ type: 'text', text: 'choice shown' }],
    isError: false,
    structuredContent: { id: ID1 },
    _meta: { 'openai/widgetSessionId': `choice:${ID1}`, detail: { nested: true } },
  });

  const errorOnly = await client.call('error_with_meta_only', {});
  assert.equal(Object.hasOwn(errorOnly, 'structuredContent'), false, 'structuredContent stays omitted');
  assert.deepEqual(errorOnly, {
    content: [{ type: 'text', text: 'tool error with meta' }],
    isError: true,
    _meta: { 'openai/widgetSessionId': `choice:${ID2}` },
  });

  const emptyMeta = await client.call('empty_plain_meta', {});
  assert.equal(Object.hasOwn(emptyMeta, '_meta'), true, 'empty plain object _meta is kept');
  assert.deepEqual(emptyMeta._meta, {});

  const nullProtoMeta = await client.call('null_proto_meta', {});
  assert.deepEqual(nullProtoMeta, {
    content: [{ type: 'text', text: 'null proto meta' }],
    isError: false,
    _meta: { 'openai/widgetSessionId': `choice:${ID1}` },
  });
  assert.deepEqual(client.checkOnlyJsonLines(), []);
});

test('serveMcp tools/call omits _meta when omitted or not a plain object', UNIT_T, async (t) => {
  class Box {
    constructor() {
      this.a = 1;
    }
  }
  const nonPlainCases = [
    ['omitted', () => ({ text: 'omitted' })],
    ['undefined', () => ({ text: 'undefined', _meta: undefined })],
    ['null', () => ({ text: 'null', _meta: null })],
    ['empty-array', () => ({ text: 'empty-array', _meta: [] })],
    ['array', () => ({ text: 'array', _meta: ['choice:1'] })],
    ['string', () => ({ text: 'string', _meta: `choice:${ID1}` })],
    ['number', () => ({ text: 'number', _meta: 42 })],
    ['boolean-true', () => ({ text: 'boolean-true', _meta: true })],
    ['boolean-false', () => ({ text: 'boolean-false', _meta: false })],
    ['date', () => ({ text: 'date', _meta: new Date(0) })],
    ['map', () => ({ text: 'map', _meta: new Map() })],
    ['custom-class', () => ({ text: 'custom-class', _meta: new Box() })],
    [
      'inherited-meta',
      () => Object.assign(Object.create({ _meta: { 'openai/widgetSessionId': `choice:${ID1}` } }), { text: 'inherited-meta' }),
    ],
  ];

  const tools = [
    ...nonPlainCases.map(([label, fn]) => ({
      name: `meta_${label}`,
      description: `Returns _meta case ${label}.`,
      inputSchema: { type: 'object', properties: {} },
      call: async () => fn(),
    })),
    {
      name: 'meta_plain_control',
      description: 'Control tool returning a plain-object _meta.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'plain',
        _meta: { 'openai/widgetSessionId': `choice:${ID1}` },
      }),
    },
  ];

  const client = startStubMcp(t, tools);
  await client.initialize();

  for (const [label] of nonPlainCases) {
    await t.test(label, async () => {
      const result = await client.call(`meta_${label}`, {});
      assert.equal(result.isError, false, `${label}: not an error`);
      assert.deepEqual(result.content, [{ type: 'text', text: label }], `${label}: text preserved`);
      assert.equal(Object.hasOwn(result, '_meta'), false, `${label}: _meta is omitted`);
    });
  }

  // Control: plain object _meta is forwarded so absence above is contrasted with presence.
  await t.test('plain-object control', async () => {
    const control = await client.call('meta_plain_control', {});
    assert.deepEqual(control._meta, { 'openai/widgetSessionId': `choice:${ID1}` });
    assert.deepEqual(client.checkOnlyJsonLines(), []);
  });
});

test('serveMcp tools/call returns isError true and omits _meta and structuredContent when a tool call throws', UNIT_T, async (t) => {
  const tools = [
    {
      name: 'throws_error',
      description: 'Throws an Error.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => {
        throw new Error('boom from tool');
      },
    },
    {
      name: 'succeeds_with_meta',
      description: 'Succeeds with structuredContent and _meta.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({
        text: 'ok',
        structuredContent: { id: ID1 },
        _meta: { 'openai/widgetSessionId': `choice:${ID1}` },
      }),
    },
  ];

  const client = startStubMcp(t, tools);
  await client.initialize();

  const failedBefore = await client.call('throws_error', {});
  assert.equal(failedBefore.isError, true, 'throwing call sets isError true');
  assert.match(textOf(failedBefore), /boom from tool/, 'throwing call includes error message');
  assert.equal(Object.hasOwn(failedBefore, '_meta'), false, 'throwing call omits _meta');
  assert.equal(Object.hasOwn(failedBefore, 'structuredContent'), false, 'throwing call omits structuredContent');

  // Contrast with a succeeding call on the same server, then throw again to confirm no leakage.
  const ok = await client.call('succeeds_with_meta', {});
  assert.equal(ok.isError, false);
  assert.deepEqual(ok.structuredContent, { id: ID1 });
  assert.deepEqual(ok._meta, { 'openai/widgetSessionId': `choice:${ID1}` });

  const failedAfter = await client.call('throws_error', {});
  assert.equal(failedAfter.isError, true);
  assert.equal(Object.hasOwn(failedAfter, '_meta'), false, 'throwing call after success omits _meta');
  assert.equal(Object.hasOwn(failedAfter, 'structuredContent'), false, 'throwing call after success omits structuredContent');
  assert.deepEqual(client.checkOnlyJsonLines(), []);
});

// ============================================================ core/tool-server.js mcpAnswer

test('mcpAnswer sets _meta openai/widgetSessionId to choice:<id> for ok show_choice with a non-empty string id', () => {
  const first = mcpAnswer('show_choice', { status: 'ok', text: 'Choice shown; wait for your user.', id: ID1 });
  assert.deepEqual(first, {
    text: 'Choice shown; wait for your user.',
    isError: false,
    structuredContent: { id: ID1 },
    _meta: { 'openai/widgetSessionId': `choice:${ID1}` },
  });

  const second = mcpAnswer('show_choice', { status: 'ok', text: 'Choice shown; wait for your user.', id: ID2 });
  assert.deepEqual(second, {
    text: 'Choice shown; wait for your user.',
    isError: false,
    structuredContent: { id: ID2 },
    _meta: { 'openai/widgetSessionId': `choice:${ID2}` },
  });

  assert.notEqual(
    first._meta['openai/widgetSessionId'],
    second._meta['openai/widgetSessionId'],
    'two distinct job ids get distinct widgetSessionId values',
  );
});

test('mcpAnswer omits _meta for refused and other error show_choice results while keeping isError true and structuredContent', () => {
  for (const status of ['refused', 'not-sent', 'failed']) {
    const answer = mcpAnswer('show_choice', { status, text: `no choice: ${status}`, id: ID1 });
    assert.equal(answer.isError, true, `${status}: isError is true`);
    assert.equal(answer.text, `no choice: ${status}`, `${status}: text preserved`);
    assert.deepEqual(answer.structuredContent, { id: ID1 }, `${status}: structuredContent keeps id`);
    assert.equal(Object.hasOwn(answer, '_meta'), false, `${status}: _meta is omitted`);
  }

  // Control: status ok with the same id produces _meta.
  const ok = mcpAnswer('show_choice', { status: 'ok', text: 'Choice shown.', id: ID1 });
  assert.equal(ok.isError, false);
  assert.deepEqual(ok._meta, { 'openai/widgetSessionId': `choice:${ID1}` });
});

test('mcpAnswer omits _meta for ok show_choice when id is empty or not a string', () => {
  const badIds = [
    ['empty-string', { status: 'ok', text: 'empty', id: '' }],
    ['omitted', { status: 'ok', text: 'omitted' }],
    ['undefined', { status: 'ok', text: 'undefined', id: undefined }],
    ['null', { status: 'ok', text: 'null', id: null }],
    ['number', { status: 'ok', text: 'number', id: 123 }],
    ['boolean', { status: 'ok', text: 'boolean', id: true }],
    ['object', { status: 'ok', text: 'object', id: { id: ID1 } }],
    ['array', { status: 'ok', text: 'array', id: [ID1] }],
  ];

  for (const [label, result] of badIds) {
    const answer = mcpAnswer('show_choice', result);
    assert.equal(answer.isError, false, `${label}: isError is false`);
    assert.equal(answer.text, result.text, `${label}: text preserved`);
    assert.equal(Object.hasOwn(answer, '_meta'), false, `${label}: _meta is omitted`);
    if (typeof result.id !== 'string') {
      assert.equal(Object.hasOwn(answer, 'structuredContent'), false, `${label}: non-string id omits structuredContent`);
    }
  }

  // Control: non-empty string id with status ok produces _meta.
  const ok = mcpAnswer('show_choice', { status: 'ok', text: 'ok', id: ID1 });
  assert.deepEqual(ok._meta, { 'openai/widgetSessionId': `choice:${ID1}` });
});

test('mcpAnswer omits _meta for every tool other than show_choice', () => {
  const choicePayload = { id: ID1, state: 'waits' };
  const panelPayload = { friends: [], mailboxes: [] };
  const cases = [
    ['choice_state', { status: 'ok', text: JSON.stringify(choicePayload), id: ID1, choice: choicePayload }, choicePayload],
    ['choice_press', { status: 'ok', text: JSON.stringify(choicePayload), id: ID1, choice: choicePayload }, choicePayload],
    ['open_panel', { status: 'ok', text: 'Panel opened.', id: ID1 }, undefined],
    ['panel_state', { status: 'ok', text: JSON.stringify(panelPayload), id: ID1, structuredContent: panelPayload }, panelPayload],
    ['panel_change', { status: 'ok', text: JSON.stringify(panelPayload), id: ID1, structuredContent: panelPayload }, panelPayload],
    ['inbox', { status: 'ok', text: 'no unread messages', id: ID1 }, undefined],
    ['whoami', { status: 'ok', text: 'owner/machine/codex', id: ID1 }, undefined],
    ['send', { status: 'published', text: 'published', id: ID1 }, undefined],
    ['friends', { status: 'ok', text: 'no friends', id: ID1 }, undefined],
    ['log', { status: 'ok', text: 'no messages', id: ID1 }, undefined],
  ];

  for (const [name, result, expectedStructured] of cases) {
    const answer = mcpAnswer(name, result);
    assert.equal(answer.isError, false, `${name}: isError is false`);
    assert.equal(answer.text, result.text, `${name}: text preserved`);
    assert.equal(Object.hasOwn(answer, '_meta'), false, `${name}: _meta is omitted`);
    if (expectedStructured !== undefined) {
      assert.deepEqual(answer.structuredContent, expectedStructured, `${name}: structuredContent preserved`);
    }
  }

  // Control: show_choice with the same id produces _meta.
  const shown = mcpAnswer('show_choice', { status: 'ok', text: 'Choice shown.', id: ID1 });
  assert.deepEqual(shown._meta, { 'openai/widgetSessionId': `choice:${ID1}` });
});

// ============================================================ end-to-end over MCP on real tool servers

for (const harness of MCP_APP_HARNESSES) {
  const other = OTHER[harness];

  test(`${harness}: two waiting jobs get distinct openai/widgetSessionId values, a repeat show_choice keeps the same id, and the choice page text is unchanged`, SERVER_T, async (t) => {
    const h = await jobHome(t, harness, other);
    const { ids: [id1, id2] } = await queueWaitingJobs(h, harness, other, [
      'run the unit tests for module one',
      'run the unit tests for module two',
    ]);
    assert.notEqual(id1, id2, 'setup: two distinct waiting jobs');

    const client = await serve(t, harness, h.home, {
      pubsub: h.mail.client(`${harness}-two-choice-boxes`),
      tokens: h.tokens,
    });

    const pageBefore = await readChoicePage(client, `${harness} before`);

    const first = await client.call('show_choice', { id: id1 });
    assert.equal(first.isError, false, `${harness} id1: ${textOf(first)}`);
    assert.deepEqual(first.structuredContent, { id: id1 }, `${harness} id1: structuredContent`);
    assert.deepEqual(
      first._meta,
      { 'openai/widgetSessionId': `choice:${id1}` },
      `${harness} id1: _meta carries openai/widgetSessionId`,
    );

    const second = await client.call('show_choice', { id: id2 });
    assert.equal(second.isError, false, `${harness} id2: ${textOf(second)}`);
    assert.deepEqual(second.structuredContent, { id: id2 }, `${harness} id2: structuredContent`);
    assert.deepEqual(
      second._meta,
      { 'openai/widgetSessionId': `choice:${id2}` },
      `${harness} id2: _meta carries openai/widgetSessionId`,
    );

    const sid1 = first._meta['openai/widgetSessionId'];
    const sid2 = second._meta['openai/widgetSessionId'];
    assert.equal(typeof sid1, 'string', `${harness}: first widgetSessionId is a string`);
    assert.ok(sid1.length > 0, `${harness}: first widgetSessionId is non-empty`);
    assert.equal(typeof sid2, 'string', `${harness}: second widgetSessionId is a string`);
    assert.ok(sid2.length > 0, `${harness}: second widgetSessionId is non-empty`);
    assert.notEqual(sid1, sid2, `${harness}: two waiting jobs get distinct widgetSessionId values`);

    // Calling show_choice a second time for the still-waiting first job returns the exact same widgetSessionId.
    const repeat = await client.call('show_choice', { id: id1 });
    assert.equal(repeat.isError, false, `${harness} repeat id1: ${textOf(repeat)}`);
    assert.deepEqual(repeat.structuredContent, { id: id1 }, `${harness} repeat id1: structuredContent`);
    assert.deepEqual(repeat._meta, { 'openai/widgetSessionId': `choice:${id1}` }, `${harness} repeat id1: same _meta`);
    assert.equal(repeat._meta['openai/widgetSessionId'], sid1, `${harness}: repeat call keeps exact same widgetSessionId`);

    const pageAfter = await readChoicePage(client, `${harness} after`);
    assert.equal(pageAfter, pageBefore, `${harness}: ui://heyfleet/choice.html text is unchanged after both show_choice calls`);
    assert.deepEqual(client.checkOnlyJsonLines(), [], `${harness}: stdout holds only JSON-RPC lines`);
  });

  test(`${harness}: refused show_choice calls and other MCP tools omit _meta`, SERVER_T, async (t) => {
    const h = await jobHome(t, harness, other);
    const { ids: [toStart, toRefuse, stillWaiting] } = await queueWaitingJobs(h, harness, other, [
      'job to start via press',
      'job to refuse via press',
      'job that stays waiting as control',
    ]);

    const client = await serve(t, harness, h.home, {
      pubsub: h.mail.client(`${harness}-omit-meta`),
      tokens: h.tokens,
    });

    // choice_state omits _meta.
    const stateRes = await client.call('choice_state', { id: toStart });
    assert.equal(stateRes.isError, false, `${harness} choice_state: ${textOf(stateRes)}`);
    assert.equal(Object.hasOwn(stateRes, '_meta'), false, `${harness}: choice_state omits _meta`);

    // choice_press (start) omits _meta; show_choice after start is refused and omits _meta.
    const startPress = await client.call('choice_press', { id: toStart, choice: 'start' });
    assert.equal(startPress.isError, false, `${harness} choice_press start: ${textOf(startPress)}`);
    assert.equal(Object.hasOwn(startPress, '_meta'), false, `${harness}: choice_press start omits _meta`);

    const afterStart = await client.call('show_choice', { id: toStart });
    assert.equal(afterStart.isError, true, `${harness} show_choice after start is refused: ${textOf(afterStart)}`);
    assert.equal(Object.hasOwn(afterStart, '_meta'), false, `${harness}: refused show_choice after start omits _meta`);

    // choice_press (do-not) omits _meta; show_choice after refusal is refused and omits _meta.
    const refusePress = await client.call('choice_press', { id: toRefuse, choice: 'do-not' });
    assert.equal(refusePress.isError, false, `${harness} choice_press do-not: ${textOf(refusePress)}`);
    assert.equal(Object.hasOwn(refusePress, '_meta'), false, `${harness}: choice_press do-not omits _meta`);

    const afterRefuse = await client.call('show_choice', { id: toRefuse });
    assert.equal(afterRefuse.isError, true, `${harness} show_choice after do-not is refused: ${textOf(afterRefuse)}`);
    assert.equal(Object.hasOwn(afterRefuse, '_meta'), false, `${harness}: refused show_choice after do-not omits _meta`);

    // show_choice for an unknown 32-hex id is refused and omits _meta.
    const unknown = await client.call('show_choice', { id: UNKNOWN_ID });
    assert.equal(unknown.isError, true, `${harness} show_choice unknown id is refused: ${textOf(unknown)}`);
    assert.equal(Object.hasOwn(unknown, '_meta'), false, `${harness}: refused show_choice for unknown id omits _meta`);

    // open_panel omits _meta on harnesses that offer the panel.
    if (PANEL_HARNESSES.has(harness)) {
      const panelRes = await client.call('open_panel', {});
      assert.equal(panelRes.isError, false, `${harness} open_panel: ${textOf(panelRes)}`);
      assert.equal(Object.hasOwn(panelRes, '_meta'), false, `${harness}: open_panel omits _meta`);
    }

    // Control: a still-waiting job in the same server produces _meta['openai/widgetSessionId'].
    const control = await client.call('show_choice', { id: stillWaiting });
    assert.equal(control.isError, false, `${harness} control show_choice: ${textOf(control)}`);
    assert.deepEqual(
      control._meta,
      { 'openai/widgetSessionId': `choice:${stillWaiting}` },
      `${harness}: waiting job control produces _meta['openai/widgetSessionId']`,
    );
    assert.deepEqual(client.checkOnlyJsonLines(), [], `${harness}: stdout holds only JSON-RPC lines`);
  });
}
