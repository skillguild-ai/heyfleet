// Helpers for the Copilot tool server tests. Not a test
// file (no .test.js suffix).
//
// - A spawn guard, set when this file is loaded: in this test process every
//   way node:child_process starts a program (all but fork, which the core test
//   helpers use) is replaced by one that records the call and refuses it. So
//   no mistake in the code under test can reach the real GitHub Copilot app,
//   `copilot`, `ps` or `gcloud` on the machine that runs the tests. The
//   plugin's modules are only loaded later (loadServer, loadWaker and the
//   loaders of helpers.js), so they bind the guarded functions. On Windows
//   alone it answers one call without starting it: the identity's icacls (see
//   icaclsRuns).
// - copilotWorld: a scratch home set up for Copilot, its store (B and C are
//   friends), and the in-memory fake Google with its two subscriptions.
// - withServers: opens tool servers over in-memory MCP streams and always
//   closes them; at each close it also checks what holds for every server:
//   only MCP on the output, no ticket in it, and no program started.

import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { icaclsPath } from '../../../core/identity.js';
import { repoRoot, scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { FAST, TOKENS, makeHome, within } from '../codex/helpers.js';
import {
  scriptsDir, loadGate, loadPreToolUse, appAncestry, lookups, preToolUseInput, copilotStore, snapshot,
} from './helpers.js';
import { sendRecorder } from './waker-helpers.js';

// ------------------------------------------------------------ the spawn guard

export const realSpawn = childProcess.spawn;
export const spawnAttempts = []; // [function name, program]
// On Windows, core/identity.js makes its files owner-only with
// execFileSync(icaclsPath(), ...). The guard answers that one call, by that
// exact path, without starting it, and lists it here rather than in
// spawnAttempts, so "no program started" stays strict. On Windows,
// test/core/identity.test.js checks the real icacls step (2027-01-01).
export const icaclsRuns = []; // [program, arguments]
// The platform the guard acts for; a test sets it to check another platform.
export const spawnGuard = { platform: process.platform };

for (const name of ['spawn', 'execFile', 'exec', 'spawnSync', 'execFileSync', 'execSync']) {
  const refuse = (file) => {
    spawnAttempts.push([name, String(file)]);
    return new Error(`the tests start no program: ${name} ${file}`);
  };
  const guarded = (file, args) => {
    if (name === 'execFileSync' && spawnGuard.platform === 'win32' && file === icaclsPath()) {
      icaclsRuns.push([file, args]);
      return Buffer.alloc(0);
    }
    throw refuse(file);
  };
  guarded[promisify.custom] = async (file) => {
    throw refuse(file);
  };
  childProcess[name] = guarded;
}
syncBuiltinESMExports();
assert.equal(execFile, childProcess.execFile, 'the spawn guard also covers named imports');

// ------------------------------------------------------------ the modules

export const loadServer = () => import(pathToFileURL(path.join(scriptsDir, 'server.js')).href);
export const loadWaker = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-waker.js')).href);

// An executable that is not there. Every server here gets it, beside `send`,
// so a server that ignored `send` would still not find the app.
export const NO_APP = '/nonexistent/github';

// The real off-switch (gate.js processOn) with the fake process table `table`.
export async function gateWith(table) {
  const { processOn } = await loadGate();
  return ({ env }) => processOn({ env, ...lookups(table()) });
}

// ------------------------------------------------------------ set-up

// Fast rounds, but no takeover of a live lease: only a released lease moves,
// however slow the machine is.
export const STEADY = { ...FAST, takeoverMs: 600_000, renewMs: 1000 };

export function copilotHome(s, name = 'home') {
  return makeHome(s, name, 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
}

export function googleFor(...homes) {
  const google = fakeGoogle({ emptyWaitMs: 20 });
  for (const { id } of homes) {
    google.addSubscription(`inbox-${id}`);
    google.addSubscription(`dir-${id}`);
  }
  return google;
}

// ctx.lease holds the store's lease until released: ctx.seed needs it, and a
// server started meanwhile stays on standby.
export function copilotWorld(t, prefix = 'issue89-srv-') {
  const s = scratch(t, prefix);
  const b = copilotHome(s);
  const google = googleFor(b);
  const ctx = copilotStore(s, b.home, { base: Date.now() - MINUTE });
  const seed = (list) => ctx.seed(list, { now: Date.now() });
  return { s, b, google, ctx, seed, store: ctx.store };
}

// Everything under home, and home's own times: equal means untouched.
export const homeState = (home) => ({ home: fs.statSync(home).mtimeMs, ...snapshot(home) });

// ------------------------------------------------------------ store reads

export const chatRows = (store) =>
  store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => [r.chat_id, `${r.bot}/${r.name}`]);
export const noticeState = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
export const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder;
export const lastNoticeOut = (store) => {
  const row = store.db.prepare(`SELECT payload FROM outbox WHERE kind = 'notice' ORDER BY seq DESC LIMIT 1`).get();
  return row ? JSON.parse(row.payload) : null;
};
// The raw row of the chat's wake state, or null. Since 2026-12-28 it holds the
// chat's wake records, { chat, wakes }, not a hold; only whether it is there,
// and whether it changed, is read through this.
export const holdOf = (store, chat) => store.getState(`copilot-wake-chat:${chat}`);

// ------------------------------------------------------------ tool calls

const tickets = new Set(); // every ticket these tests gave to a call

// The arguments of a call from `chat`, as Copilot makes it: the preToolUse
// hook (in a desktop app chat) puts its one-time ticket into them.
export async function callArgs(home, chat, tool, args = {}, { now } = {}) {
  const { preToolUseFor } = await loadPreToolUse();
  const input = preToolUseInput({ sessionId: chat, toolName: `heyfleet-${tool}`, toolArgs: args });
  const out = JSON.parse(preToolUseFor({ input, env: {}, home, now, ...lookups(appAncestry()) }));
  assert.match(out.modifiedArgs?.chat_ticket ?? '', /^[0-9a-f]{32}$/, `set-up: the hook gives ${tool} a ticket`);
  tickets.add(out.modifiedArgs.chat_ticket);
  return out.modifiedArgs;
}

export function noteTicket(ticket) {
  tickets.add(ticket);
  return ticket;
}

// ------------------------------------------------------------ servers

// Runs body(open, openWith). open(options) starts a Copilot tool server that
// is on (the app's ancestry), with a `send` that records and answers true and
// a `ready` that says yes (`ready: undefined` leaves the server its own);
// openWith(start, label) starts any other tool server. Both give
// { server, client, close, send? }. Every server is closed at the end; a
// failed close fails the test, unless the body already did.
export async function withServers(body) {
  const opened = [];

  async function openWith(start, label) {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const server = await start({ input, output });
    let closing = null;
    const close = () => {
      closing ??= (async () => {
        client.end();
        await within(server.closed, 20_000, `${label}: closed`);
        assert.deepEqual(client.checkOnlyJsonLines(), [], `${label}: only MCP on the output`);
        for (const ticket of tickets) assert.ok(!client.raw.includes(ticket), `${label}: no ticket in the output`);
        assert.deepEqual(spawnAttempts.splice(0), [], `${label}: no program started`);
      })();
      return closing;
    };
    opened.push(close);
    return { server, client, close };
  }

  async function open({ home, google, label = 'copilot', ...options }) {
    const { startCopilotToolServer } = await loadServer();
    const recorder = sendRecorder(true);
    const gate = await gateWith(appAncestry);
    const pubsub = google.client(label);
    const one = await openWith(
      ({ input, output }) =>
        startCopilotToolServer({
          home, env: {}, gate, appExecutable: NO_APP, input, output, pubsub, tokens: TOKENS, certs,
          send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options,
        }),
      label,
    );
    // A call from `chat`, through the hook.
    const from = async (chat, tool, args) => one.client.text(tool, await callArgs(home, chat, tool, args));
    return { ...one, pubsub, sent: recorder.calls, from };
  }

  let done = false;
  try {
    await body(open, openWith);
    done = true;
  } finally {
    const problems = [];
    for (const close of opened) await close().catch((error) => problems.push(error));
    if (done && problems.length > 0) throw problems[0];
  }
}
