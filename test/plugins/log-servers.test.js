// The tool `log` through each tool server, over MCP: core/tool-server.js
// (Claude Code, Codex, GitHub Copilot), plugins/orca/bin/server.js and
// plugins/antigravity/scripts/server.js (step 6 of the change
// hand-over-jobs-with-trust-per-friend).
// Written from the requirement, not from the code: spec harness-plugins "The
// same tools everywhere" (`log` shows the record of this app; the results are
// the same in every harness; scenario "The tools of a job": `log` is there;
// scenario "Tool server started before setup": every tool answers "not set
// up"); message-delivery "Both sides keep a record" (filters, the whole record
// by id, refusals); design.md of the change, decision 19 (a read-only tool with
// from, to, since, until and id, for the store of its own app).
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); the notices go with the real tools,
// publisher and receiver before the tool server starts.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startToolServer, TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { notSetUp } from '../core/helpers/not-set-up.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const HARNESSES = ['claude-code', 'codex', 'copilot', 'orca', 'antigravity'];
const OTHER = { 'claude-code': 'codex', codex: 'claude-code', copilot: 'codex', orca: 'claude-code', antigravity: 'codex' };
const PROPERTIES = ['from', 'to', 'since', 'until', 'id'];
const textOf = (result) => result.content.map((c) => c.text).join('');

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} still hangs after ${ms} ms`)), ms);
    }),
  ]);
}

// One tool server of `harness` on `home`, closed when the test ends.
async function serve(t, harness, home, { pubsub, tokens = TOKENS } = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: {}, orca: async () => ({ ok: false }), input, output, submitTimeoutMs: 300 });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({ harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300 });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

function assertLogDefinition(tools, where) {
  const log = tools.find((x) => x.name === 'log');
  assert.ok(log, `${where}: the tool log is listed`);
  assert.equal(log.inputSchema.type, 'object', where);
  assert.deepEqual(Object.keys(log.inputSchema.properties).sort(), [...PROPERTIES].sort(), `${where}: its five properties`);
  for (const name of PROPERTIES) {
    assert.equal(log.inputSchema.properties[name].type, 'string', `${where}: ${name} is a string`);
    assert.ok(log.inputSchema.properties[name].description?.length > 0, `${where}: ${name} has a description`);
  }
  assert.deepEqual(log.inputSchema.required ?? [], [], `${where}: nothing is required`);
  assert.ok(log.description.length > 0, `${where}: log has a description`);
  assert.doesNotMatch(log.description, /heyfleet log/, `${where}: it tells nobody to type a command`);
}

test('TOOL_DEFINITIONS has log, with from, to, since, until and id, all strings', () => {
  assertLogDefinition(TOOL_DEFINITIONS, 'core');
});

for (const harness of HARNESSES) {
  test(`${harness}: not set up, log is listed and answers the not-set-up text as an error`, T, async (t) => {
    const s = scratch(t, `log-bare-${harness}-`);
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    const client = await serve(t, harness, home, { pubsub: google.client(`${harness}-bare`) });
    assert.equal(textOf(await client.call('inbox', {})), notSetUp(harness), 'set-up: the server is not set up');
    assertLogDefinition((await client.request('tools/list')).result.tools, harness);
    for (const args of [{}, { from: 'owner/mac-b/codex' }, { id: '0'.repeat(32) }]) {
      const r = await client.call('log', args);
      assert.equal(r.isError, true, `${harness} ${JSON.stringify(args)}: isError`);
      assert.equal(textOf(r), notSetUp(harness), harness);
    }
  });
}

for (const harness of HARNESSES) {
  const other = OTHER[harness];
  test(`${harness}: log lists and answers over MCP, with what this app sent and received, its filters, an id, and its refusals`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    await h.noticeGoes(other, harness); // received here
    await h.noticeGoes(harness, other); // sent from here
    const here = h.me(harness).address;
    const there = h.me(other).address;
    const client = await serve(t, harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens });
    const friends = await client.call('friends', { action: 'list' });
    assert.ok(textOf(friends).includes(there), `set-up: the server runs on the set-up home: ${textOf(friends)}`);

    assertLogDefinition((await client.request('tools/list')).result.tools, harness);

    const all = await client.call('log', {});
    assert.notEqual(all.isError, true, textOf(all));
    const lines = textOf(all).split('\n');
    assert.equal(lines.length, 2, textOf(all));
    const received = lines.find((l) => l.split('  ')[1] === 'received');
    const sent = lines.find((l) => l.split('  ')[1] === 'sent');
    assert.ok(received, `a received line: ${textOf(all)}`);
    assert.ok(sent, `a sent line: ${textOf(all)}`);
    assert.ok(received.includes(`  ${there}/alpha -> ${here}/main  |  message; read `), received);
    assert.ok(received.split('  |  ')[2].startsWith(`from ${other} to ${harness} at `), received);
    assert.ok(sent.includes(`  ${here}/alpha -> ${there}/main  |  message; `), sent);
    assert.ok(sent.split('  |  ')[2].startsWith(`from ${harness} to ${other} at `), sent);

    const fromThere = await client.call('log', { from: there });
    assert.equal(textOf(fromThere), received, 'from the other app: what was received from it');
    const toThere = await client.call('log', { to: `${there}/` });
    assert.equal(textOf(toThere), sent, 'to the other app: what was sent to it');
    const later = await client.call('log', { since: '2100-01-01' });
    assert.equal(textOf(later), 'no messages');
    assert.notEqual(later.isError, true);

    const id = received.split('  ')[2];
    assert.match(id, /^[0-9a-f]{32}$/);
    const detail = await client.call('log', { id });
    assert.notEqual(detail.isError, true, textOf(detail));
    const detailLines = textOf(detail).split('\n');
    for (const line of ['direction: received', `id: ${id}`, `from: ${there}/alpha`, `to: ${here}/main`, 'kind: message', 'Text:']) {
      assert.ok(detailLines.includes(line), `${line}:\n${textOf(detail)}`);
    }

    const unknown = await client.call('log', { id: '0'.repeat(32) });
    assert.equal(unknown.isError, true, 'a refusal is an error');
    assert.ok(textOf(unknown).startsWith('refused: no message with that id'), textOf(unknown));
    const badSince = await client.call('log', { since: 'last week' });
    assert.equal(badSince.isError, true);
    assert.ok(textOf(badSince).startsWith('refused: since must be'), textOf(badSince));
    const badUntil = await client.call('log', { until: '2027-01-15T10:00' });
    assert.equal(badUntil.isError, true);
    assert.ok(textOf(badUntil).startsWith('refused: until must be'), textOf(badUntil));
  });
}
