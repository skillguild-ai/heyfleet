// The Copilot plugin's tool server (design.md "Copilot plugin", "Mailroom and
// lease" and "Off-switch"; tasks.md 36.5, issue 89). mcp.json starts it as
// `./scripts/run-node.sh ./scripts/server.js` from the plugin folder.
//
// On only in the GitHub Copilot desktop app (gate.js processOn). On: core's
// tool server for the `copilot` identity, which gives the four tools and runs
// the mailroom under the lease while this chat is loaded. Which chat calls
// comes only from the one-time ticket of the preToolUse hook. While this
// process's mailroom holds the lease, the waker (waker.js) wakes the chat the
// routing picks when a wake-on notice for it arrives, with the app's own
// `github session send`. A successful inbox call from a chat ends that chat's
// outstanding wake. No desktop notification (owner, 2026-12-19). Off: an MCP
// server with no tools, which opens nothing and writes nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_EXECUTABLE, processOn } from './gate.js';
import { startWaker, copilotSend, clearWake } from './waker.js';
import { agentMsgDir } from '../core/identity.js';
import { readFallback } from '../core/chats.js';
import { startToolServer } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';

const HARNESS = 'copilot';

export async function startCopilotToolServer({
  home = os.homedir(),
  env = process.env,
  // The off-switch, asked once, before anything else.
  gate = processOn,
  appExecutable = APP_EXECUTABLE,
  input,
  output,
  pubsub,
  tokens,
  certs,
  send = copilotSend(appExecutable),
  wakeEveryMs = 1000,
  holdMs,
  // The waker's clock; the mailroom has its own (mailroom.clock).
  clock,
  log,
  mailroom: mailroomOptions = {},
  submitTimeoutMs,
  // Test seam: called after each tool call, as core's onCall. No product
  // caller passes it; it lets a test act between a read and its return.
  onCall,
} = {}) {
  if (!gate({ env })) {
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
  // The waker runs with the mailroom's own lease on the mailroom's store, so
  // it writes and sends only while this process holds the lease. Not set up:
  // no mailroom, no waker.
  const lease = server.mailroom?.lease ?? null;
  const dir = agentMsgDir(HARNESS, { home });
  if (lease && !closing) {
    waker = startWaker({ store: lease.store, lease, send, everyMs: wakeEveryMs, clock, holdMs, log, onError: mailroomOptions.onError, fallback: () => readFallback(dir) });
  }
  const closed = server.closed.then(() => stopWaker());
  return { on: true, closed, mailroom: server.mailroom };
}

async function main() {
  const env = process.env;
  const home = os.homedir();
  const on = processOn({ env });
  const dir = agentMsgDir(HARNESS, { home });
  let pubsub = null;
  let tokens = null;
  let certs = null;
  if (on && fs.existsSync(path.join(dir, 'identity.json')) && fs.existsSync(path.join(dir, 'config.json'))) {
    const { createPubSub } = await import('../core/pubsub.js');
    const { createTokenHelper } = await import('../core/gcloud-tokens.js');
    const { googleCerts } = await import('../core/account-proof.js');
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    tokens = createTokenHelper();
    pubsub = createPubSub({ project: config.project, account: config.account, impersonate: config.robot ?? undefined, tokens });
    certs = googleCerts();
  }
  const inputEnded = new Promise((resolve) => process.stdin.once('end', resolve));
  const server = await startCopilotToolServer({
    home,
    env,
    gate: () => on, // decided above, once for this process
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
