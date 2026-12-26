// The plugin servers of Codex and GitHub Copilot hand `choice` on to the tool
// server (step 7 of the change hand-over-jobs-with-trust-per-friend, after the
// review of 2026-12-25; defaults switched on after the first round of live
// checks on 2026-12-26): startCodexToolServer (plugins/codex/scripts/server.js)
// and startCopilotServer (core/copilot-server.js) take an optional `choice`
// that overrides CHOICE_SWITCH. With choice left out or true tools/list has
// show_choice and resources/list serves ui://heyfleet/choice.html; with choice
// false, neither.
// Written from the interface, not from the code: spec chat-views "Where each
// app shows the choice and the panel"; design.md decision 18 (show_choice is
// offered only in a plugin whose app draws the choice).
//
// The homes are set up as `heyfleet setup` leaves them (makeHome), with a fake
// Google; the Copilot server runs under the spawn guard of
// test/plugins/copilot/server-helpers.js, so no program is started.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { startCopilotServer } from '../../core/copilot-server.js';
import { scratch } from '../core/helpers/procs.js';
import { certs } from '../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { APP_CODEX, FAST, TOKENS, makeHome, within } from './codex/helpers.js';
import { sendRecorder } from './copilot/waker-helpers.js';
import { STEADY, copilotHome, googleFor, withServers } from './copilot/server-helpers.js';
import { CHOICE_TOOL_NAMES, CHOICE_URI_TEXT, PAGE_MIME_TEXT } from '../core/helpers/choice-page.js';

const T = { timeout: 60_000 };
const namesOf = async (client) => (await client.request('tools/list')).result.tools.map((tool) => tool.name);

async function assertChoicePage(client, listed, what) {
  const res = await client.request('resources/list', {});
  assert.equal(res.error, undefined, `${what}: ${JSON.stringify(res.error)}`);
  const entry = res.result.resources.find((r) => r.uri === CHOICE_URI_TEXT);
  if (listed) {
    assert.ok(entry, `${what}: choice page is listed`);
    assert.equal(entry.mimeType, PAGE_MIME_TEXT, `${what}: choice page MIME type`);
  } else {
    assert.equal(entry, undefined, `${what}: choice page is not listed`);
  }
}

for (const [what, extra, listed] of [
  ['choice true', { choice: true }, true],
  ['choice false', { choice: false }, false],
  ['choice left out', {}, true],
]) {
  test(`startCodexToolServer with ${what}: show_choice is ${listed ? '' : 'not '}listed`, T, async (t) => {
    const s = scratch(t, 'choice-codex-');
    const set = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = googleFor(set);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const server = await startCodexToolServer({
      home: set.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: google.client('codex'), tokens: TOKENS, certs,
      queue: async () => true, wakeEveryMs: 20, mailroom: FAST, ...extra,
    });
    try {
      assert.equal(server.on, true, 'set-up: the server is on');
      const init = await client.initialize();
      assert.equal(typeof init.result.capabilities.resources, 'object', `${what}: resources capability`);
      const names = await namesOf(client);
      for (const name of ['friends', 'inbox', 'log', 'send', 'whoami']) assert.ok(names.includes(name), `${name} stays`);
      for (const name of CHOICE_TOOL_NAMES) assert.equal(names.includes(name), listed, `${what}: ${name}`);
      await assertChoicePage(client, listed, what);
    } finally {
      client.end();
      await within(server.closed, 10_000, 'the codex server to close');
    }
  });
}

for (const [what, extra, listed] of [
  ['choice true', { choice: true }, true],
  ['choice false', { choice: false }, false],
  ['choice left out', {}, true],
]) {
  test(`startCopilotServer with ${what}: show_choice is ${listed ? '' : 'not '}listed`, T, async (t) => {
    const s = scratch(t, 'choice-copilot-');
    const set = copilotHome(s);
    const google = googleFor(set);
    await withServers(async (_open, openWith) => {
      const recorder = sendRecorder(true);
      const one = await openWith(
        ({ input, output }) =>
          startCopilotServer({
            home: set.home, input, output, pubsub: google.client('copilot'), tokens: TOKENS, certs, send: recorder.send,
            wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...extra,
          }),
        'startCopilotServer',
      );
      const init = await one.client.initialize();
      assert.equal(typeof init.result.capabilities.resources, 'object', `${what}: resources capability`);
      const names = await namesOf(one.client);
      for (const name of ['friends', 'inbox', 'log', 'send', 'whoami']) assert.ok(names.includes(name), `${name} stays`);
      for (const name of CHOICE_TOOL_NAMES) assert.equal(names.includes(name), listed, `${what}: ${name}`);
      await assertChoicePage(one.client, listed, what);
      await one.close();
    });
  });
}
