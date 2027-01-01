// The Codex plugin's tool server (docs/design.md, the Codex row of the wake table
// and "Each plugin"). mcp.json starts it as
// `./scripts/run-node.sh ./scripts/server.js` from the plugin folder.
//
// On only in the Codex app (gate.js toolServerOn). On: core's tool server for
// the `codex` identity, which gives the tools and runs a mailroom runner under
// the lease. The app ends this process when it unloads its chat, 3 hours after
// the chat went off screen (seen 2026-12-27). So, once set up, it starts the
// plugin's mailroom process (mailroom.js), which lives as long as the app's
// `codex app-server`, when none runs: it claims the process's row, at its
// start before its own mailroom runner may take the lease, and every 60 s,
// and hands the row's token to the process when it asks, only while that
// claim still holds. While a current row stands, this
// process's runner stays a standby and gives the lease up (core/mailroom.js
// standby); it takes over when the row is gone or stale, as when the process
// stopped by itself.
// While this process's mailroom holds the lease, the waker wakes the chat the
// routing picks (a chat that holds an identity) when a notice for it
// arrives, by queueing one message to it with the app's own codex, the
// executable the gate checked (waker.js), and by loading the chat in the
// background when that message does not start (opener.js). A successful inbox
// call from a chat ends that chat's outstanding wake. The lines that the
// mailroom process kept in the store for the app's log are written to this
// process's standard error, once each, and deleted (untold.js). No desktop
// notification.
// Off: an MCP server with no tools, which opens nothing and writes nothing,
// except one line to its standard error when it is off only because its
// parent could not be looked up (main).

import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { toolServerOn, underOrca, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue, codexDequeue, inboxRead } from './waker.js';
import { chatOpener } from './opener.js';
import { fallbackOf } from './config.js';
import path from 'node:path';
import {
  claimHolds,
  mailroomProcessRunning,
  claimMailroomProcess,
  releaseMailroomProcess,
  spawnMailroomProcess,
} from './mailroom.js';
import { tellUntold } from './untold.js';
import { startToolServer, packageVersion, readSetupConfig, STORE_FILE } from '../core/tool-server.js';
import { heyfleetDir } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { requireTopics } from '../core/pubsub.js';
import { serveMcp } from '../core/mcp.js';
import { startProblem } from '../core/problems.js';

const HARNESS = 'codex';
// What the line says when the mailroom process did not start (mailroom.js).
const REFUSED = {
  'lookup-failed': "the app's processes could not be looked up",
  launcher: "it was not started by this plugin's tool server",
  'app-server': "its app-server is not the app's own codex app-server",
  'app-server-gone': 'its app-server ended before it started',
};
const UNKNOWN_PARENT = 'codex tool server: its parent process could not be looked up, so this tool server offers no Heyfleet tools';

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
  dequeue = codexDequeue(parentExecutable, { env, home }),
  // Loads a chat that the app has not loaded (opener.js). Only main() makes
  // the real one, so no test can open an app by leaving it out.
  opener = null,
  wakeEveryMs = 1000,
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
  // Starts the mailroom process for a claimed token and gives the child, or
  // null (mailroom.js spawnMailroomProcess). Only main() gives the real one,
  // so no test can start a process by leaving it out.
  startMailroomProcess = null,
  mailroomProcessEveryMs = 60_000,
  // Writes a line that the mailroom process kept in the store to the app's
  // log (untold.js): synchronous, so a write that fails throws and the row
  // stays.
  writeLine = (text) => fs.writeSync(2, text),
  untoldEveryMs = 5000,
  // Runs fn once after ms and gives a function that cancels it; a test seam.
  later = (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
  // A row that a busy store kept this server from giving back is tried again
  // every releaseRetryMs, releaseTries tries in all, and at each later event
  // of the child.
  releaseRetryMs = 1000,
  releaseTries = 30,
  // The clock of the process's row: its claim, the answer to its ask, and
  // whether it runs.
  processClock = Date.now,
  // Opens a store that this server opens itself besides core's: at its
  // start, and for a clean-up or an answer before it has the lease.
  openStoreFile = openStore,
} = {}) {
  if (!toolServerOn({ env, parentExecutable })) {
    const served = serveMcp({ input, output, server: { name: 'heyfleet', version: packageVersion() }, tools: [] });
    return { on: false, closed: served.closed, mailroom: null };
  }

  let waker = null;
  let closing = false;
  let wakerStopping = null;
  let processTimer = null;
  let untoldTimer = null;
  let lease = null;
  let server = null;
  let gaveBack = false;
  const dir = heyfleetDir(HARNESS, { home });

  // fn on the mailroom's store or, before this server has one, on a store
  // opened for it. It throws when the store is busy.
  const onStore = (fn) => {
    if (lease) return fn(lease.store);
    const store = openStoreFile(path.join(dir, STORE_FILE), { create: false });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  // The claim of token still stands, on one read: the process may be given it.
  const confirmClaim = (token) => {
    if (closing) return false;
    try {
      return onStore((store) => claimHolds(store, token, { now: processClock() }));
    } catch {
      return false; // busy: no answer; the child then ends, and the row is given back
    }
  };
  // The clean-up for one child that is gone: the row is given back when it
  // still holds token. It is done only once a try did not throw (the row is
  // gone, or another token holds it); then this server's standby runner is
  // woken, so that it takes the lease at once. A try that a busy store stops
  // is tried again later, and at the child's next event.
  const cleanUp = (token) => {
    let done = false;
    let tries = 0;
    let cancel = null;
    const attempt = () => {
      if (done || closing || tries >= releaseTries) return; // else the row runs out after 45 s
      cancel?.();
      cancel = null;
      tries += 1;
      try {
        onStore((store) => releaseMailroomProcess(store, token));
      } catch {
        if (tries < releaseTries) cancel = later(releaseRetryMs, attempt);
        return; // else the row runs out after 45 s
      }
      done = true;
      gaveBack = true;
      server?.mailroom?.kick?.();
    };
    return attempt;
  };
  // A process that did not start says why; one line for each reason, once.
  const told = new Set();
  const tellRefused = (reason) => {
    const text = Object.hasOwn(REFUSED, reason) ? REFUSED[reason] : null;
    if (!text || told.has(reason)) return;
    try {
      writeLine(`heyfleet: codex mailroom process not started: ${text}\n`);
      told.add(reason);
    } catch {
      // told at its next refusal
    }
  };
  // Claims the row when no current one stands and starts the process with
  // its token. A start that fails, at once or later (a missing executable
  // gives 'error' and 'close' with no 'exit'), and a child that ends while
  // this server runs, give the row back at once, so that this server's
  // runner does not wait for a process that is not there.
  const ensure = (store) => {
    if (closing || !startMailroomProcess) return;
    let token = null;
    try {
      token = claimMailroomProcess(store, { now: processClock() });
    } catch {
      return; // busy: tried again at the next look
    }
    if (!token) return;
    const gone = cleanUp(token);
    let child = null;
    try {
      child = startMailroomProcess(token, { confirm: () => confirmClaim(token), onRefused: tellRefused });
    } catch {
      child = null;
    }
    if (!child) {
      gone();
      return;
    }
    for (const event of ['error', 'exit', 'close']) child.once?.(event, gone);
  };
  // At the start, before core's runner can take the lease.
  if (startMailroomProcess) {
    try {
      // Only a setup that core's tool server takes too: the topics are checked
      // before anything is opened (a pair that collides opens no store).
      const setup = readSetupConfig(dir);
      if (setup) requireTopics(setup.config);
      if (setup) {
        const store = openStoreFile(path.join(dir, STORE_FILE));
        try {
          ensure(store);
        } finally {
          store.close();
        }
      }
    } catch {
      // not set up or unreadable: core's tool server says so
    }
  }
  const stopWaker = () => {
    closing = true;
    if (processTimer) clearInterval(processTimer);
    processTimer = null;
    if (untoldTimer) clearInterval(untoldTimer);
    untoldTimer = null;
    if (waker && !wakerStopping) wakerStopping = waker.stop();
    return wakerStopping;
  };

  let activeLeaseAbort = null;
  const onMailroomState = (state) => {
    if (state === 'active') {
      activeLeaseAbort?.abort();
      activeLeaseAbort = new AbortController();
    } else {
      activeLeaseAbort?.abort();
      activeLeaseAbort = null;
    }
    mailroomOptions.onState?.(state);
  };

  server = await startToolServer({
    harness: HARNESS,
    home,
    input,
    output,
    stderr,
    pubsub,
    makePubSub,
    tokens,
    certs,
    // A standby while the mailroom process's row stands (spec harness-plugins
    // "Codex plugin in the Codex app": a tool server holds the lease only
    // while no such process runs).
    mailroom: { standby: (store) => mailroomProcessRunning(store, { now: processClock() }), ...mailroomOptions, onState: onMailroomState },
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
  lease = server.mailroom?.lease ?? null;
  // A row given back while core's runner started: it may already wait.
  if (gaveBack) server.mailroom?.kick?.();
  if (lease && !closing) {
    waker = startWaker({
      store: lease.store,
      lease,
      queue,
      dequeue,
      opener,
      everyMs: wakeEveryMs,
      log,
      onError: server.onWakeError,
      fallback: () => fallbackOf(home),
      leaseSignal: () => activeLeaseAbort?.signal ?? null,
    });
  }
  if (lease && !closing && startMailroomProcess) {
    processTimer = setInterval(() => ensure(lease.store), mailroomProcessEveryMs);
    processTimer.unref?.();
  }
  // The lines that the mailroom process could not write: at the start and
  // every untoldEveryMs until the input ends, each once, then deleted.
  if (lease && !closing) {
    const tell = () => {
      if (closing) return;
      try {
        tellUntold(lease.store, { write: writeLine });
      } catch {
        // tried again at the next look
      }
    };
    tell();
    untoldTimer = setInterval(tell, untoldEveryMs);
    untoldTimer.unref?.();
  }
  const closed = server.closed.then(() => stopWaker());
  return { on: true, closed, mailroom: server.mailroom };
}

export async function main(deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  // A given null stands for a look-up that failed.
  const parent = Object.hasOwn(deps, 'parentExecutable') ? deps.parentExecutable : executableOf(process.ppid);
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const on = toolServerOn({ env, parentExecutable: parent });
  // Off only because its parent could not be looked up (ps or /proc gave no
  // answer): it cannot tell the Codex app from the command line, so it stays
  // off, and says so once on its standard error, as a plain diagnostic
  // (2026-12-29; it was silent).
  if (!on && parent === null && !underOrca(env)) {
    try {
      stderr.write(`heyfleet: ${UNKNOWN_PARENT}\n`);
    } catch {
      // nothing else to tell it to
    }
  }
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
    startMailroomProcess: (token, { confirm, onRefused } = {}) =>
      spawnMailroomProcess({ appServerPid: process.ppid, token, env, confirm, onRefused }),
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
