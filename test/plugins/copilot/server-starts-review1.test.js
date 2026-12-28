// The test that review round 1 of the Copilot start records ran: a real tool
// server whose start records folder cannot be written by this user.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md, scenario "A server that could not write its
// record": a chat that holds kq/home resumes while its tool server runs, and
// that server could not write its record because the folder cannot be
// written. Then the hook adds no line and still gives the unread hint, and
// the waker writes no line for that chat either.
//
// The server is the real startCopilotToolServer (plugins/copilot/scripts/
// server.js) on a set-up home (copilotWorld), with COPILOT_AGENT_SESSION_ID =
// CHAT_1 and servers/ at mode 0500 before the start; the hook is the real
// sessionStartAnswer, and the waker's serverRuns is the server's default.
// Skipped as root and on Windows, where the mode does not bind. The mode is
// put back before the scratch folder is removed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { waitFor, sleep } from '../../core/helpers/procs.js';
import { CHAT_1, unreadLine, appAncestry, lookups, sessionStartInput, copilotDir, setIdentity, loadSessionStart } from './helpers.js';
import { logRecorder } from './waker-helpers.js';
import { copilotWorld, withServers } from './server-helpers.js';

const T = { timeout: 60_000, skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user that file modes bind (not root, not Windows)' : false };

// The line of the MODIFIED requirement in openspec/changes/copilot-starts-its-tools-again
// (2026-12-28): the start tool first, /mcp reload second, a new chat last.
const LINE =
  "heyfleet: Heyfleet's tools were not running in this chat when it came back. If you need them now, for unread notices or because your user asked, " +
  'call the tool heyfleet_start_tools once to start them again, then use them. If they still do not run, ask your user to type /mcp reload in this chat and send it ' +
  '(it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.';
const isNoServerLine = (line) => line.includes('did not start Heyfleet');

// A set-up home where CHAT_1 holds kq/home and has one unread notice, its
// lease free, and servers/ at 0500. body runs; the mode is put back after.
async function readOnlyWorld(t, body) {
  const w = copilotWorld(t, 'issue119-ro-');
  await setIdentity(w.store, CHAT_1, 'kq');
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  w.ctx.lease.release();
  const servers = path.join(copilotDir(w.b.home), 'servers');
  fs.mkdirSync(servers, { recursive: true });
  fs.chmodSync(servers, 0o500);
  try {
    await body(w, servers);
  } finally {
    fs.chmodSync(servers, 0o700);
  }
}

test('the server could not write its record (servers/ is 0500): a resume of CHAT_1 gets the unread hint and no line', T, async (t) => {
  await readOnlyWorld(t, async (w, servers) => {
    await withServers(async (open) => {
      // ready says no: the waker sends nothing, so the notice stays for the hint.
      const { server, sent } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, ready: async () => false });
      assert.equal(server.on, true, 'set-up: the server runs');
      assert.ok(server.mailroom, 'set-up: set up, with a mailroom');
      assert.deepEqual(fs.readdirSync(servers), [], 'set-up: no record could be written');

      const { sessionStartAnswer } = await loadSessionStart();
      const waits = [];
      const out = await sessionStartAnswer({
        input: sessionStartInput({ sessionId: CHAT_1, source: 'resume' }),
        env: {},
        home: w.b.home,
        now: Date.now(),
        sleep: async (ms) => { waits.push(ms); },
        ...lookups(appAncestry()),
      });
      assert.equal(out, JSON.stringify({ additionalContext: unreadLine(1, 'kq') }), 'the hint only');
      assert.ok(!out.includes(LINE), 'no line');
      assert.deepEqual(sent, [], 'set-up: no wake was sent meanwhile');
    });
  });
});

test('the server could not write its record (servers/ is 0500): after a sent wake to CHAT_1, the waker\'s default check writes no line', T, async (t) => {
  await readOnlyWorld(t, async (w) => {
    const log = logRecorder();
    await withServers(async (open) => {
      const { server, sent } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, log: log.log, checkAfterMs: 50 });
      assert.equal(server.on, true, 'set-up: the server runs');
      await waitFor(() => sent.length > 0, { timeoutMs: 20_000, what: 'the wake' });
      assert.equal(sent[0][0], CHAT_1, 'set-up: the wake went to CHAT_1');
      await sleep(500);
      assert.deepEqual(log.lines.filter(isNoServerLine), [], JSON.stringify(log.lines));
    });
  });
});
