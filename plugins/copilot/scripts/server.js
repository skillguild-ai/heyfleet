// The Copilot plugin's tool server (docs/design.md "Copilot plugin", "Mailroom and
// lease" and "Off-switch"). mcp.json starts it as
// `./scripts/run-node.sh ./scripts/server.js` from the plugin folder.
//
// On only in the GitHub Copilot desktop app (gate.js processOn). On: core's
// tool server for the `copilot` identity with its waker (core/copilot-server.js),
// which gives the tools and runs the mailroom under the lease while this
// chat is loaded. Which chat calls comes only from the one-time ticket of the
// preToolUse hook. While this process's mailroom holds the lease, the waker
// (core/copilot-waker.js) wakes the chat the routing picks when a
// notice for it arrives, with the app's own `github session send`, once the app
// has run for 20 seconds (core/copilot-app.js). A successful inbox call from a
// chat ends that chat's outstanding wake. No desktop notification. Off: an MCP
// server with no tools, which opens nothing and writes nothing.
//
// On, it first writes its start record for the chat that Copilot gives it in
// COPILOT_AGENT_SESSION_ID (core/copilot-starts.js), so that the
// session-start hook and the waker can tell when Copilot did not start this
// server for a chat (2026-12-27).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_EXECUTABLE, processOn } from './gate.js';
import { copilotReady } from '../core/copilot-app.js';
import { copilotSend } from '../core/copilot-waker.js';
import { startCopilotServer } from '../core/copilot-server.js';
import { recordServerStart } from '../core/copilot-starts.js';
import { heyfleetDir, IDENTITY_FILE } from '../core/identity.js';
import { CONFIG_FILE } from '../core/setup.js';
import { packageVersion } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';
import { startProblem } from '../core/problems.js';

export async function startCopilotToolServer({
  home = os.homedir(),
  env = process.env,
  // The off-switch, asked once, before anything else.
  gate = processOn,
  appExecutable = APP_EXECUTABLE,
  input,
  output,
  pubsub,
  makePubSub,
  tokens,
  certs,
  send = copilotSend(appExecutable),
  // The app starts this server while it is still starting itself.
  ready = copilotReady(),
  // The process its start record names.
  pid = process.pid,
  // wakeEveryMs, holdMs, clock, log, mailroom, submitTimeoutMs, onCall,
  // serverRuns, checkAfterMs: as
  // core/copilot-server.js takes them.
  ...options
} = {}) {
  if (!gate({ env })) {
    const served = serveMcp({ input, output, server: { name: 'heyfleet', version: packageVersion() }, tools: [] });
    return { on: false, closed: served.closed, mailroom: null };
  }
  // Only once Copilot is set up: a server that is not set up creates no files.
  const dir = heyfleetDir('copilot', { home });
  if (fs.existsSync(path.join(dir, IDENTITY_FILE)) && fs.existsSync(path.join(dir, CONFIG_FILE))) {
    recordServerStart(dir, { chat: env?.COPILOT_AGENT_SESSION_ID, pid });
  }
  const server = await startCopilotServer({ home, input, output, pubsub, makePubSub, tokens, certs, send, ready, ...options });
  return { on: true, ...server };
}

export async function main(deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const gate = deps.gate ?? processOn;
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const on = gate({ env });
  let makePubSub = null;
  let tokens = null;
  let certs = null;
  if (on) {
    const { createPubSub } = await import('../core/pubsub.js');
    const { createTokenHelper } = await import('../core/gcloud-tokens.js');
    const { googleCerts } = await import('../core/account-proof.js');
    tokens = deps.tokens ?? createTokenHelper();
    makePubSub = deps.makePubSub ?? createPubSub;
    certs = deps.certs ?? googleCerts();
  }
  const inputEnded = new Promise((resolve) => input.once('end', resolve));
  const server = await startCopilotToolServer({
    home,
    env,
    gate: () => on, // decided above, once for this process
    input,
    output,
    makePubSub,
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
      process.stderr.write(`heyfleet tool server: ${startProblem(error, 'copilot')}\n`);
      process.exit(1);
    },
  );
}
