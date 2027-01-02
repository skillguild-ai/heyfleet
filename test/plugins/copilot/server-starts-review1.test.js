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
// server.js) on a set-up home, with COPILOT_AGENT_SESSION_ID = CHAT_1 and
// servers/ at mode 0500 before the start; the hook is the real
// sessionStartAnswer, and the waker's serverRuns is the server's default.
// Skipped as root and on Windows, where the mode does not bind. The mode is
// put back before the scratch folder is removed.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases and the fake Google's
// empty pulls move only when the test moves them. The per-test timeout is only
// a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { TOKENS } from '../codex/helpers.js';
import {
  CHAT_1, unreadLine, appAncestry, lookups, sessionStartInput,
  copilotDir, copilotStore, setIdentity, loadSessionStart,
} from './helpers.js';
import { logRecorder, sendRecorder } from './waker-helpers.js';
import {
  NO_APP, STEADY, spawnAttempts, gateWith, copilotHome, googleFor, loadServer,
} from './server-helpers.js';

const T = { timeout: 60_000, skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user that file modes bind (not root, not Windows)' : false };
const EMPTY_WAIT_MS = 20;

// The line of the MODIFIED requirement in openspec/changes/copilot-starts-its-tools-again
// (2026-12-28): the start tool first, /mcp reload second, a new chat last.
const LINE =
  "heyfleet: Heyfleet's tools were not running in this chat when it came back. If you need them now, for unread notices or because your user asked, " +
  'call the tool heyfleet_start_tools once to start them again, then use them. If they still do not run, ask your user to type /mcp reload in this chat and send it ' +
  '(it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.';
const isNoServerLine = (line) => line.includes('did not start Heyfleet');

async function withHeldServers(clock, body) {
  const opened = [];
  const dbs = new Set();
  const origExec = DatabaseSync.prototype.exec;
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.exec = function exec(...args) {
    dbs.add(this);
    return origExec.apply(this, args);
  };
  DatabaseSync.prototype.prepare = function prepare(...args) {
    dbs.add(this);
    return origPrepare.apply(this, args);
  };

  async function openWith(start, label, outMs = () => 0) {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const server = await start({ input, output });
    const entry = {
      server,
      client,
      label,
      outMs,
      closed: false,
      attempted: false,
      settled: false,
      close: null,
    };
    const markClosed = () => { entry.closed = true; };
    Promise.resolve(server.closed).then(markClosed, markClosed);
    let closing = null;
    const close = () => {
      entry.attempted = true;
      closing ??= (async () => {
        client.end();
        await clock.runDue();
        await clock.finish(server.closed, `${label}: closed`, outMs());
        assert.deepEqual(client.checkOnlyJsonLines(), [], `${label}: only MCP on the output`);
        assert.deepEqual(spawnAttempts.splice(0), [], `${label}: no program started`);
        entry.settled = true;
      })();
      return closing;
    };
    entry.close = close;
    opened.push(entry);
    return { server, client, close };
  }

  async function open({ home, google, label = 'copilot', ...options }) {
    const { startCopilotToolServer } = await loadServer();
    const recorder = sendRecorder(true);
    const gate = await gateWith(appAncestry);
    const pubsub = google.client(label);
    const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
    const one = await openWith(
      ({ input, output }) =>
        startCopilotToolServer({
          home, env: {}, gate, appExecutable: NO_APP, input, output, pubsub, tokens: TOKENS, certs,
          send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options,
        }),
      label,
      outMs,
    );
    return { ...one, pubsub, sent: recorder.calls };
  }

  let done = false;
  try {
    await body(open, openWith);
    done = true;
  } finally {
    const problems = [];
    try {
      if (done) {
        for (const entry of opened) await entry.close().catch((error) => problems.push(error));
      }
      // On a failed body or failed close, close any server lease and SQLite
      // handle left open by a hung or delayed stop before scratch removes the
      // folder; green runs skip this so the product itself must close them
      // (2027-01-01).
      if (!done || problems.length > 0) {
        for (const entry of opened) {
          if (entry.settled) continue;
          try { entry.client.end(); } catch {}
          if (!entry.attempted && !entry.closed) {
            try {
              await clock.runDue();
              await clock.finish(entry.server.closed, `${entry.label}: cleanup close`, Math.min(200, Math.max(entry.outMs(), 200)));
            } catch {}
          }
          if (!entry.closed) {
            try { entry.server.mailroom?.lease?.release(); } catch {}
            try { entry.server.mailroom?.lease?.store?.close(); } catch {}
          }
        }
        for (const db of dbs) {
          try { if (db.isOpen) db.close(); } catch {}
        }
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
    if (done && problems.length > 0) throw problems[0];
  }
}

// A set-up home where CHAT_1 holds kq/home and has one unread notice, its
// lease free, and servers/ at 0500. body runs; the mode is put back after.
async function readOnlyWorld(t, body) {
  const s = scratch(t, 'issue119-ro-');
  const clock = heldClock(t, NOW);
  const b = copilotHome(s);
  const google = googleFor(b);
  const ctx = copilotStore(s, b.home, { base: NOW - MINUTE });
  await setIdentity(ctx.store, CHAT_1, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: NOW });
  ctx.lease.release();
  const servers = path.join(copilotDir(b.home), 'servers');
  fs.mkdirSync(servers, { recursive: true });
  fs.chmodSync(servers, 0o500);
  try {
    await body({ s, clock, b, google, ctx, store: ctx.store }, servers);
  } finally {
    fs.chmodSync(servers, 0o700);
  }
}

test('the server could not write its record (servers/ is 0500): a resume of CHAT_1 gets the unread hint and no line', T, async (t) => {
  await readOnlyWorld(t, async (w, servers) => {
    await withHeldServers(w.clock, async (open) => {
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
      assert.deepEqual(waits, [], 'no wait when the servers folder cannot be written');
      assert.equal(out, JSON.stringify({ additionalContext: unreadLine(1, 'kq') }), 'the hint only');
      assert.ok(!out.includes(LINE), 'no line');
      assert.deepEqual(sent, [], 'set-up: no wake was sent meanwhile');
    });
  });
});

test('the server could not write its record (servers/ is 0500): after a sent wake to CHAT_1, the waker\'s default check writes no line', T, async (t) => {
  await readOnlyWorld(t, async (w) => {
    const log = logRecorder();
    await withHeldServers(w.clock, async (open) => {
      const { server, sent } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, log: log.log, checkAfterMs: 50 });
      assert.equal(server.on, true, 'set-up: the server runs');
      await w.clock.until(() => sent.length > 0, 'the wake', 5000);
      assert.equal(sent[0][0], CHAT_1, 'set-up: the wake went to CHAT_1');
      await watch(w.clock, 500, () => {
        assert.deepEqual(log.lines.filter(isNoServerLine), [], JSON.stringify(log.lines));
      });
    });
  });
});
