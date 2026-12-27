// The tool `friends` with the actions `connect` and `jobs` through each tool
// server, end to end over MCP: core/tool-server.js (Claude Code, Codex,
// GitHub Copilot), plugins/orca/bin/server.js and
// plugins/antigravity/scripts/server.js. Each passes its home folder on, so
// that connect finds the apps of this computer.
// Written from the requirement, not from the code: spec harness-plugins "The
// same tools everywhere" (friends supports jobs with address and start, and
// connect with no other parameter; the results are the same in every
// harness; the description says what the tool does and does not tell an
// agent to call it; scenario "The tools of a job" as far as friends goes);
// identity-and-friends "The agent connects the apps on one computer".
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer, TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs } from '../core/helpers/messages.js';
import { atOnceAnswerLineIn } from '../core/helpers/answers.js';
import { APP_LS } from './antigravity/helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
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

// One tool server of `harness` on h's home, closed when the test ends.
async function serve(t, h, harness) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home: h.home, env: {}, orca: async () => ({ ok: false }), input, output, submitTimeoutMs: 300 });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home: h.home,
      env: {},
      parentExecutable: APP_LS,
      input,
      output,
      pubsub: h.mail.client(`${harness}-server`),
      tokens: h.tokens,
      certs,
      submitTimeoutMs: 300,
      pollMs: 20,
      takeoverMs: 600_000,
      renewMs: 50,
      leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({
      harness,
      home: h.home,
      input,
      output,
      pubsub: h.mail.client(`${harness}-server`),
      tokens: h.tokens,
      certs,
      mailroom: { ...FAST, onError: () => {} },
      submitTimeoutMs: 300,
    });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

// The apps on this computer for each server: the server's own and one other.
const CASES = [
  ['claude-code', 'codex'],
  ['codex', 'claude-code'],
  ['copilot', 'codex'],
  ['orca', 'claude-code'],
  ['antigravity', 'codex'],
];

for (const [harness, other] of CASES) {
  test(`${harness}: friends connect makes it and ${other} friends, the answer counts them, and jobs sets ${other} at once`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    const client = await serve(t, h, harness);

    const connected = await client.call('friends', { action: 'connect' });
    assert.notEqual(connected.isError, true, textOf(connected));
    const lines = textOf(connected).split('\n');
    assert.equal(lines[0], 'apps on this computer: 1 connected, 0 updated, 0 already friends, 0 skipped, 0 failed, 0 left out');
    assert.equal(lines.length, 2, textOf(connected));
    assert.ok(lines[1].includes(harness) && lines[1].includes(other), lines[1]);
    h.assertFriends(harness, other);

    const address = h.me(other).address;
    const set = await client.call('friends', { action: 'jobs', address, start: 'at-once' });
    assert.notEqual(set.isError, true, textOf(set));
    // The line names the panel in every app but GitHub Copilot, which draws
    // none and points to the agent instead (2026-12-26).
    assert.equal(textOf(set), `Jobs from ${address} now start at once.\n${atOnceAnswerLineIn(harness)}`);
    if (harness !== 'copilot') assert.ok(textOf(set).endsWith(AT_ONCE_LINE), `${harness}: keeps the panel`);
    else assert.doesNotMatch(textOf(set), /\bpanel\b/i, 'copilot: no panel');
    const list = await client.call('friends', { action: 'list' });
    assert.ok(textOf(list).split('\n').some((l) => l.startsWith(`${address} — friend — `) && l.includes(' — jobs: at-once')), textOf(list));

    const back = await client.call('friends', { action: 'jobs', address, start: 'ask' });
    assert.equal(textOf(back), `Jobs from ${address} now wait for your user each time.`);

    const wrong = await client.call('friends', { action: 'jobs', address: 'owner/nowhere/codex', start: 'at-once' });
    assert.equal(wrong.isError, true, 'a refusal is an error');
    assert.equal(textOf(wrong), 'no friend at owner/nowhere/codex; nothing was changed');
  });
}

// A failed connect is an error in the MCP answer, as heyfleet connect exits 1
// (review of the pull request, 2026-12-25); its text stays as it is.
const THIRD = { 'claude-code': 'orca', codex: 'orca', copilot: 'orca', orca: 'codex', antigravity: 'orca' };
for (const [harness, other] of CASES) {
  test(`${harness}: a friends connect in which a pair fails answers as an error, with the counts and the failure lines`, T, async (t) => {
    const h = connectHome(t);
    const third = THIRD[harness];
    await h.installAll(harness, other, third);
    const client = await serve(t, h, harness);
    const mend = h.breakFriendWrites(other); // every write to the friends of `other` fails
    let failed;
    try {
      failed = await client.call('friends', { action: 'connect' });
    } finally {
      mend();
    }
    const text = textOf(failed);
    assert.equal(failed.isError, true, `a failed connect is an error: ${text}`);
    const lines = text.split('\n');
    assert.equal(lines[0], 'apps on this computer: 1 connected, 0 updated, 0 already friends, 0 skipped, 2 failed, 0 left out', text);
    for (const peer of [harness, third]) {
      assert.equal(
        lines.filter((l) => l.includes(peer) && l.includes(other) && l.endsWith('failed: a store could not be read or written; connect the apps again')).length,
        1,
        `the failure of ${peer} and ${other} is named: ${text}`,
      );
    }
    h.assertFriends(harness, third);
  });
}

test('the friends tool, in core and as the Orca tool server lists it: the seven actions, address, start, and a description that names jobs and connect', T, async (t) => {
  const h = connectHome(t);
  await h.install('orca');
  const client = await serve(t, h, 'orca');
  const listed = (await client.request('tools/list')).result.tools;
  for (const [where, tools] of [['core', TOOL_DEFINITIONS], ['Orca', listed]]) {
    const friends = tools.find((x) => x.name === 'friends');
    const { properties } = friends.inputSchema;
    assert.deepEqual(properties.action.enum, ['list', 'add', 'remove', 'confirm', 'jobs', 'connect', 'mailboxes'], where);
    assert.equal(properties.code.type, 'string', where);
    assert.equal(properties.address.type, 'string', where);
    assert.equal(properties.start.type, 'string', where);
    assert.deepEqual(properties.start.enum, ['ask', 'at-once'], where);
    assert.ok(properties.address.description?.length > 0, `${where}: address has a description`);
    assert.ok(properties.start.description?.length > 0, `${where}: start has a description`);
    assert.match(friends.description, /\bjobs\b/, `${where}: the description names jobs`);
    assert.match(friends.description, /\bconnect\b/, `${where}: the description names connect`);
    assert.match(friends.description, /\bat-once\b|\bat once\b/, `${where}: it says what jobs sets`);
    assert.match(friends.description, /\b(?:computer|machine)\b/, `${where}: it says what connect does`);
    assert.doesNotMatch(friends.description, /heyfleet connect/, `${where}: it tells nobody to type the command`);
  }
});
