// Tests of the Codex tool server's start, plugins/codex/scripts/server.js
// main(deps), when it is off because the look-up of its parent failed.
//
// Requirement: openspec/specs/harness-plugins/spec.md "Codex plugin in the
// Codex app" (it is on only in the Codex app, and off inside Orca and in the
// standalone Codex command line) and the issue's case that a tool server
// that may not list processes is off with no word to anyone (2026-12-29):
// - "the look-up of its parent failed": with no Orca variable and a parent
//   that could not be looked up (deps.parentExecutable null), it lists no
//   tools and writes to its standard error exactly the one line
//   LOOKUP_FAILED_LINE below, and nothing else: a plain diagnostic that gives
//   the user no advice, such as to quit the app or to open it again (decided
//   2026-12-29);
// - "inside Orca": an ORCA_ variable keeps it off with no such line, also
//   when the look-up of its parent failed too, and also with the app's codex;
// - "a codex outside the app": a parent such as /usr/local/bin/codex keeps it
//   off with no such line.
//
// Written from the issue and the public interface only, before the code:
// main(deps) with deps.env, deps.home, deps.parentExecutable (present: used as
// is, null meaning that the look-up failed), deps.input and deps.output
// (streams, as the MCP server uses them) and deps.stderr ({ write(text) }).
// main returns once its input ends and the server closed. No network, no live
// app, no timer deciding a result: each reply is awaited for itself, and only
// the test's own timeout guards a stall. The home is a scratch folder under
// <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../../../plugins/codex/scripts/server.js';
import { scratch } from '../../core/helpers/procs.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { APP_CODEX, listTree } from './helpers.js';

const TIMEOUT = { timeout: 30_000 };
const LOOKUP_FAILED_LINE = 'heyfleet: codex tool server: its parent process could not be looked up, so this tool server offers no Heyfleet tools\n';

// Runs main(deps) on a scratch home with the given env and parent, asks for
// its tools, ends its input and waits for main to return. Gives the tools, all
// that it wrote to deps.stderr, and what it created under the home.
async function runMain(t, { env, parentExecutable }) {
  const s = scratch(t, 'issue153-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  let errors = '';
  const stderr = { write: (text) => { errors += String(text); return true; } };
  const returned = main({ env, home, parentExecutable, input, output, stderr });
  await client.initialize();
  const listed = await client.request('tools/list', {});
  client.end();
  await returned;
  return { tools: listed.result?.tools, reply: listed, errors, created: listTree(home) };
}

test('parent look-up failed (parentExecutable null), no Orca variable: no tools, and stderr is exactly the one diagnostic line, with no restart advice', TIMEOUT, async (t) => {
  const run = await runMain(t, { env: {}, parentExecutable: null });
  assert.deepEqual(run.tools, [], `no tools (reply: ${JSON.stringify(run.reply)})`);
  assert.equal(run.errors, LOOKUP_FAILED_LINE, 'stderr is exactly the one diagnostic line');
  assert.doesNotMatch(run.errors, /quit|open it again|restart/i, `no advice to quit, restart or open the app again (stderr was: ${JSON.stringify(run.errors)})`);
  assert.deepEqual(run.created, [], 'nothing created under the home');
});

test('inside Orca (ORCA_TERMINAL_ID): no tools and no line on stderr, with the parent look-up failed too, and with the app\'s codex as parent', TIMEOUT, async (t) => {
  for (const [what, parentExecutable] of [['parent look-up failed', null], ["the app's codex", APP_CODEX]]) {
    const run = await runMain(t, { env: { ORCA_TERMINAL_ID: 'x' }, parentExecutable });
    assert.deepEqual(run.tools, [], `${what}: no tools (reply: ${JSON.stringify(run.reply)})`);
    assert.equal(run.errors, '', `${what}: nothing on stderr`);
    assert.deepEqual(run.created, [], `${what}: nothing created under the home`);
  }
});

test('a codex outside the app (/usr/local/bin/codex) as parent, no Orca variable: no tools and no line on stderr', TIMEOUT, async (t) => {
  const run = await runMain(t, { env: {}, parentExecutable: '/usr/local/bin/codex' });
  assert.deepEqual(run.tools, [], `no tools (reply: ${JSON.stringify(run.reply)})`);
  assert.equal(run.errors, '', 'nothing on stderr');
  assert.deepEqual(run.created, [], 'nothing created under the home');
});
