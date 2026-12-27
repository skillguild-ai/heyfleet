// The Codex plugin's tool server (docs/design.md, the Codex row of the wake table
// and "Each plugin"). mcp.json starts it as
// `./scripts/run-node.sh ./scripts/server.js` from the plugin folder.
//
// On only in the Codex app (gate.js toolServerOn). On: core's tool server for
// the `codex` identity, which gives the tools and runs a mailroom runner under
// the lease. The app ends this process when it unloads its chat, 3 hours after
// the chat went off screen (seen 2026-12-27). So, once set up, it starts the
// plugin's mailroom process (mailroom.js), which lives as long as the app's
// `codex app-server`, when none runs: at its start and every 60 s. That process
// then usually holds the lease, and this one stays a standby, which takes over
// when the process stops by itself.
// While this process's mailroom holds the lease, the waker wakes the chat the
// routing picks (a chat that holds an identity) when a notice for it
// arrives, by queueing one message to it with the app's own codex, the
// executable the gate checked (waker.js), and by loading the chat in the
// background when that message does not start (opener.js). A successful inbox
// call from a chat ends that chat's outstanding wake. No desktop notification.
// Off: an MCP server with no tools, which opens nothing
// and writes nothing.

import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { toolServerOn, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue, inboxRead } from './waker.js';
import { chatOpener } from './opener.js';
import { fallbackOf } from './config.js';
import { mailroomProcessRunning, spawnMailroomProcess } from './mailroom.js';
import { startToolServer, packageVersion } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';
import { startProblem } from '../core/problems.js';

const HARNESS = 'codex';

export async function startCodexToolServer({
  home = os.homedir(),
  env = process.env,
  parentExecutable = null,
  input,
  output,
  stderr,
  pubsub,
  makePubSub,
  tokens,
  certs,
  queue = codexQueue(parentExecutable),
  // Loads a chat that the app has not loaded (opener.js). Only main() makes
  // the real one, so no test can open an app by leaving it out.
  opener = null,
  wakeEveryMs = 1000,
  holdMs,
  log,
  mailroom: mailroomOptions = {},
  submitTimeoutMs,
  // The switch of the press on a held mailbox row of the panel; left out,
  // core's switch for Codex holds (core/panel.js).
  panelPress,
  // Test seam: called after each tool call, as core's onCall. No product
  // caller passes it; it lets a test act between a read and its return.
  onCall,
  // Overrides the switch of the choice (core/views.js), for tests and test builds.
  choice,
  // Starts the mailroom process (mailroom.js spawnMailroomProcess). Only main()
  // gives the real one, so no test can start a process by leaving it out.
  startMailroomProcess = null,
  mailroomProcessEveryMs = 60_000,
} = {}) {
  if (!toolServerOn({ env, parentExecutable })) {
    const served = serveMcp({ input, output, server: { name: 'heyfleet', version: packageVersion() }, tools: [] });
    return { on: false, closed: served.closed, mailroom: null };
  }

  let waker = null;
  let closing = false;
  let wakerStopping = null;
  let processTimer = null;
  const stopWaker = () => {
    closing = true;
    if (processTimer) clearInterval(processTimer);
    processTimer = null;
    if (waker && !wakerStopping) wakerStopping = waker.stop();
    return wakerStopping;
  };

  const server = await startToolServer({
    harness: HARNESS,
    home,
    input,
    output,
    stderr,
    pubsub,
    makePubSub,
    tokens,
    certs,
    mailroom: mailroomOptions,
    submitTimeoutMs,
    // A chat that read its inbox may be woken again at once. The hold ends
    // inside the read's own transaction: a wake recorded after the read stays.
    // A line that still waits in Codex's queue stays held (waker.js).
    onInboxRead: (store, chat) => inboxRead(store, chat),
    onCall,
    onInputEnd: stopWaker,
    choice,
    // The panel's press opens a chat with the same link as the opener. The
    // user pressed in ChatGPT, so no app is given back the front (2026-12-25).
    ...(opener ? { openChat: (chat) => opener.open(chat) } : {}),
    ...(panelPress !== undefined ? { panelPress } : {}),
  });
  // The waker runs with the mailroom's own lease on the mailroom's store: a
  // round records and queues only while this process holds the lease, checked
  // inside the write transaction and again right before queueing.
  // Not set up: no mailroom, no waker.
  const lease = server.mailroom?.lease ?? null;
  if (lease && !closing) {
    waker = startWaker({ store: lease.store, lease, queue, opener, everyMs: wakeEveryMs, holdMs, log, onError: server.onWakeError, fallback: () => fallbackOf(home) });
  }
  if (lease && !closing && startMailroomProcess) {
    // Started when its row is missing or old; a second one ends at once.
    const ensure = () => {
      if (closing) return;
      try {
        if (!mailroomProcessRunning(lease.store)) startMailroomProcess();
      } catch {
        // a failed start is tried again at the next look
      }
    };
    ensure();
    processTimer = setInterval(ensure, mailroomProcessEveryMs);
    processTimer.unref?.();
  }
  const closed = server.closed.then(() => stopWaker());
  return { on: true, closed, mailroom: server.mailroom };
}

export async function main(deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const parent = deps.parentExecutable ?? executableOf(process.ppid);
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const on = toolServerOn({ env, parentExecutable: parent });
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
  const server = await startCodexToolServer({
    home,
    env,
    parentExecutable: parent,
    opener: chatOpener(),
    // The app's codex app-server is this process's parent (the gate checked it).
    startMailroomProcess: () => spawnMailroomProcess({ appServerPid: process.ppid, env }),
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
      process.stderr.write(`heyfleet tool server: ${startProblem(error, 'codex')}\n`);
      process.exit(1);
    },
  );
}
