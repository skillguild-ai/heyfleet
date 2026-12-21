// The Codex plugin's tool server (design.md, the Codex row of the wake table
// and "Each plugin"; issue 16.1). mcp.json starts it as
// `./scripts/run-node.sh ./scripts/server.js` from the plugin folder.
//
// On only in the Codex app (gate.js toolServerOn). On: core's tool server for
// the `codex` identity, which gives the four tools and runs the mailroom under
// the lease (the app keeps this process up between turns: spike, task 3).
// While this process's mailroom holds the lease, the waker wakes the chat the
// routing picks (a chat that holds an identity) when a wake-on notice for it
// arrives, by queueing one message to it with the app's own codex, the
// executable the gate checked (waker.js). A successful inbox call from a chat
// ends that chat's outstanding wake. No
// desktop notification (owner, 2026-12-19). Off: an MCP server with no tools,
// which opens nothing and writes nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { toolServerOn, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue, clearWake } from './waker.js';
import { fallbackOf } from './config.js';
import { startToolServer } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';

const HARNESS = 'codex';

const codexDir = (home) => path.join(home, '.agent-msg', HARNESS);
const isSetUp = (home) =>
  fs.existsSync(path.join(codexDir(home), 'identity.json')) && fs.existsSync(path.join(codexDir(home), 'config.json'));

export async function startCodexToolServer({
  home = os.homedir(),
  env = process.env,
  parentExecutable = null,
  input,
  output,
  pubsub,
  tokens,
  certs,
  queue = codexQueue(parentExecutable),
  wakeEveryMs = 1000,
  holdMs,
  log,
  mailroom: mailroomOptions = {},
  submitTimeoutMs,
  // Test seam: called after each tool call, as core's onCall. No product
  // caller passes it; it lets a test act between a read and its return.
  onCall,
} = {}) {
  if (!toolServerOn({ env, parentExecutable })) {
    const served = serveMcp({ input, output, server: { name: 'agent-msg', version: '0.0.0' }, tools: [] });
    return { on: false, closed: served.closed, mailroom: null };
  }

  let waker = null;
  let closing = false;
  let wakerStopping = null;
  const stopWaker = () => {
    closing = true;
    if (waker && !wakerStopping) wakerStopping = waker.stop();
    return wakerStopping;
  };

  const server = await startToolServer({
    harness: HARNESS,
    home,
    input,
    output,
    pubsub,
    tokens,
    certs,
    mailroom: mailroomOptions,
    submitTimeoutMs,
    // A chat that read its inbox may be woken again at once. The hold ends
    // inside the read's own transaction: a wake recorded after the read stays.
    onInboxRead: (store, chat) => clearWake(store, chat),
    onCall,
    onInputEnd: stopWaker,
  });
  // The waker runs with the mailroom's own lease on the mailroom's store: a
  // round records and queues only while this process holds the lease, checked
  // inside the write transaction and again right before queueing.
  // Not set up: no mailroom, no waker.
  const lease = server.mailroom?.lease ?? null;
  if (lease && !closing) {
    waker = startWaker({ store: lease.store, lease, queue, everyMs: wakeEveryMs, holdMs, log, onError: mailroomOptions.onError, fallback: () => fallbackOf(home) });
  }
  const closed = server.closed.then(() => stopWaker());
  return { on: true, closed, mailroom: server.mailroom };
}

async function main() {
  const env = process.env;
  const home = os.homedir();
  const parent = executableOf(process.ppid);
  const on = toolServerOn({ env, parentExecutable: parent });
  let pubsub = null;
  let tokens = null;
  let certs = null;
  if (on && isSetUp(home)) {
    const { createPubSub } = await import('../core/pubsub.js');
    const { createTokenHelper } = await import('../core/gcloud-tokens.js');
    const { googleCerts } = await import('../core/account-proof.js');
    const config = JSON.parse(fs.readFileSync(path.join(codexDir(home), 'config.json'), 'utf8'));
    tokens = createTokenHelper();
    pubsub = createPubSub({ project: config.project, account: config.account, impersonate: config.robot ?? undefined, tokens });
    certs = googleCerts();
  }
  const inputEnded = new Promise((resolve) => process.stdin.once('end', resolve));
  const server = await startCodexToolServer({
    home,
    env,
    parentExecutable: parent,
    input: process.stdin,
    output: process.stdout,
    pubsub,
    tokens,
    certs,
  });
  // As core's tool server: the lease is released at once on close; a pull
  // still in flight at Google is not waited for beyond a few seconds.
  await Promise.race([server.closed, inputEnded.then(() => delay(5000, undefined, { ref: false }))]);
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`agent-msg tool server: ${error?.message ?? error}\n`);
      process.exit(1);
    },
  );
}
