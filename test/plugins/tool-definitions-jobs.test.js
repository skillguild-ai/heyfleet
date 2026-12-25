// The tools of a job in every app (step 5 of the change
// hand-over-jobs-with-trust-per-friend): `send` offers `job`, `inbox` offers
// `start`, no description asks for a link to an issue or pull request, and every
// tool server, also those of Orca and Antigravity, hands both on to the tools.
// Written from the requirement and the public interface, not from the code:
// spec harness-plugins "The same tools everywhere" (scenario "The tools of a
// job"), message-delivery "A job travels in the message" (no answer of a tool
// asks for a link), "A job starts at once only when its sender is set to start
// at once" (`inbox` with `start`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startToolServer } from '../../core/tool-server.js';
import { issueTicket } from '../../core/chats.js';
import { runToolServer as runClaudeToolServer } from '../../plugins/claude-code/lib/plugin.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { startCopilotToolServer } from '../../plugins/copilot/scripts/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE } from '../core/helpers/messages.js';
import { repoRoot, scratch } from '../core/helpers/procs.js';
import { APP_LS } from './antigravity/helpers.js';
import {
  KQ_ID, HOME_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, within,
} from './orca/helpers.js';

// The Codex app's own codex binary, as the plugin recognizes its parent (as in test/one-source-issue149.test.js).
const CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex';

const COPIES = [
  'core/tool-server.js',
  ...['antigravity', 'claude-code', 'codex', 'copilot', 'orca'].map((name) => `plugins/${name}/core/tool-server.js`),
];
const textOf = (result) => result.content.map((c) => c.text).join('');
const NO_JOB_HERE = 'refused: this chat has no job with that id';
// job reaches send: a job with fyi is refused by send itself. A job that is not a
// boolean is refused earlier, by the schema check of core/mcp.js, so its own
// refusal is tested through createTools in test/core/jobs-told.test.js.
const JOB_WITH_FYI = 'not sent: a job expects something, so it goes without fyi';

for (const rel of COPIES) {
  test(`${rel}: send offers job (true or false), and inbox offers start (the id of a job) beside id; neither is required`, async () => {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), rel);
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, rel)).href);
    const send = TOOL_DEFINITIONS.find((d) => d.name === 'send');
    const inbox = TOOL_DEFINITIONS.find((d) => d.name === 'inbox');
    assert.equal(send.inputSchema.properties.job?.type, 'boolean');
    assert.ok(send.inputSchema.properties.job.description?.length > 0);
    assert.equal(inbox.inputSchema.properties.start?.type, 'string');
    assert.ok(inbox.inputSchema.properties.start.description?.length > 0);
    assert.deepEqual(Object.keys(inbox.inputSchema.properties).sort(), ['id', 'start']);
    for (const d of [send, inbox]) {
      assert.ok(!(d.inputSchema.required ?? []).includes('job') && !(d.inputSchema.required ?? []).includes('start'), d.name);
    }
  });

  test(`${rel}: send names a job and asks for no link to an issue or pull request; inbox names start and no longer says to act only through a linked issue`, async () => {
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, rel)).href);
    const send = TOOL_DEFINITIONS.find((d) => d.name === 'send');
    const inbox = TOOL_DEFINITIONS.find((d) => d.name === 'inbox');
    const sendTexts = [send.description, ...Object.values(send.inputSchema.properties).map((p) => p.description ?? '')].join('\n');
    assert.match(send.description, /\bjob\b/, send.description);
    assert.doesNotMatch(sendTexts, /\bissue or pull request\b|\bpull request\b|\bplus a link\b/i, sendTexts);
    assert.match(inbox.description, /\bstart\b/, inbox.description);
    assert.doesNotMatch(inbox.description, /\bact only through\b|\bissue or pull request\b|\blinks?\b/i, inbox.description);
  });
}

// ------------------------------------------------------------ the tool servers of the five apps

test('each of the five tool servers, before setup, lists send with job and inbox with start, as core defines them', async (t) => {
  const { TOOL_DEFINITIONS } = await import('../../core/tool-server.js');
  const core = (name) => JSON.stringify(TOOL_DEFINITIONS.find((d) => d.name === name).inputSchema.properties);
  const home = scratch(t, 'jobs-tools-').dir;
  const cases = [
    ['claude-code', ({ input, output }) => runClaudeToolServer({ env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, home, input, output })],
    ['codex', ({ input, output }) => startCodexToolServer({ env: {}, parentExecutable: CODEX_APP_BIN, home, input, output })],
    ['copilot', ({ input, output }) => startCopilotToolServer({ env: {}, gate: () => true, home, input, output })],
    ['antigravity', ({ input, output }) => startAntigravityToolServer({ env: {}, parentExecutable: APP_LS, home, input, output })],
    ['orca', ({ input, output }) => startOrcaToolServer({ env: { PATH: '/usr/bin:/bin' }, home, orca: async () => ({ ok: true, result: { worktrees: [] } }), input, output })],
  ];
  for (const [label, start] of cases) {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await start({ input, output });
    let tools;
    try {
      await client.initialize();
      tools = (await client.request('tools/list')).result.tools;
    } finally {
      client.end();
      await within(server.closed ?? Promise.resolve(), 10_000, `${label} to close`);
    }
    const send = tools.find((d) => d.name === 'send');
    const inbox = tools.find((d) => d.name === 'inbox');
    assert.equal(send?.inputSchema.properties.job?.type, 'boolean', label);
    assert.equal(inbox?.inputSchema.properties.start?.type, 'string', label);
    assert.equal(JSON.stringify(send.inputSchema.properties), core('send'), `${label}: send as core defines it`);
    assert.equal(JSON.stringify(inbox.inputSchema.properties), core('inbox'), `${label}: inbox as core defines it`);
  }
});

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const CHATS = {
  'claude-code': '5f0c2a8e-1b7d-4c1e-9a3f-0000000000a1',
  codex: '019b2e3a-7c41-7d22-9e10-0000000000b1',
  copilot: '7d3e1f20-44aa-4c2b-8e9d-0000000000c1',
  antigravity: 'a9c4e7b2-1d3f-4e5a-b6c7-0000000000d1',
};

async function serve(t, h, harness) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = harness === 'antigravity'
    ? await startAntigravityToolServer({
      home: h.home, env: {}, parentExecutable: APP_LS, input, output, pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
    })
    : await startToolServer({
      harness, home: h.home, input, output, pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, certs,
      mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
    });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

for (const [harness, chat] of Object.entries(CHATS)) {
  test(`${harness}: the tool server hands start on to inbox and job on to send`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const client = await serve(t, h, harness);
    const store = h.openOf(harness);
    const call = async (tool, args = {}) => textOf(await client.call(tool, { ...args, chat_ticket: issueTicket(store, { chat }) }));
    await call('whoami', { name: 'kq' });
    assert.equal(await call('inbox', { start: 'f'.repeat(32) }), NO_JOB_HERE);
    assert.equal(await call('send', { to: 'owner/mac-x/codex/kq', body: 'please run the tests', job: true, fyi: true }), JOB_WITH_FYI);
  });
}

test('orca: the tool server of an Orca chat hands start on to inbox and job on to send', T, async (t) => {
  const s = scratch(t, 'jobs-orca-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  ctx.lease.release();
  const chats = chatsOf('kq', [{ id: HOME_S, home: true }]);
  const { orca } = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]), chats: { [KQ_ID]: chats, kq: chats } });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca, input, output, submitTimeoutMs: 300 });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the Orca tool server to close');
  });
  await client.initialize();
  assert.equal(textOf(await client.call('inbox', { start: 'f'.repeat(32) })), NO_JOB_HERE);
  assert.equal(textOf(await client.call('send', { to: 'owner/mac-x/codex/kq', body: 'please run the tests', job: true, fyi: true })), JOB_WITH_FYI);
});
