#!/usr/bin/env node
// The Antigravity plugin's mailroom sidecar (docs/design.md, the
// Antigravity row of the wake table and "Each plugin": Antigravity).
//
// Started by the Antigravity desktop app via sidecar.json -> start.sh (running
// system Node 26 from ~/.heyfleet/antigravity/node-path). Runs while the app
// runs, even with no chat open. Holds the mailroom lease, pulls inbox and
// directory, drains the outbox, refreshes the card, and wakes open chats for
// each notice.
//
// Off inside an Orca chat, pane or terminal (checked first, before opening anything).
// Until setup has run (identity.json + config.json), logs one line and waits
// without creating files or exiting in a restart loop.

import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sidecarOn } from '../../scripts/gate.js';
import { HARNESS, antigravityDir, fallbackOf } from '../../scripts/config.js';
import { STORE_FILE, problemLines, readSetup } from '../../core/tool-server.js';
import { identityReader } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { startMailroom } from '../../core/mailroom.js';
import { topicsReader } from '../../core/pubsub.js';
import { startProblem } from '../../core/problems.js';
import { startAntigravityWaker, conversationChecker, agentapiSender } from './waker.js';

const STOP_WAIT_MS = 5000;

function defaultLog(line) {
  process.stderr.write(`${line}\n`);
}

export async function startAntigravityMailroom({
  home = os.homedir(),
  env = process.env,
  pubsub,
  makePubSub,
  tokens,
  certs,
  checkChat,
  sendMessage,
  wakeEveryMs = 1000,
  setupPollMs = 5000,
  log = defaultLog,
  mailroom: mailroomOptions = {},
} = {}) {
  if (!sidecarOn({ env })) {
    return { on: false, ready: false, mailroom: null, stop: async () => {} };
  }

  const dir = antigravityDir(home);
  let stopped = false;
  let store = null;
  let mailroom = null;
  let waker = null;
  let wakerStopping = null;
  let stopping = null;
  let setupTimer = null;
  let starting = false;

  const lines = { harness: HARNESS, from: 'heyfleet antigravity mailroom', write: (line) => log(line.trimEnd()) };
  const onError = mailroomOptions.onError ?? problemLines(lines);

  const stopWaker = () => {
    if (waker && !wakerStopping) wakerStopping = waker.stop();
    return wakerStopping;
  };

  const resolvedCheck =
    checkChat ??
    conversationChecker({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
    });
  const resolvedSend =
    sendMessage ??
    agentapiSender({
      exe: env.ANTIGRAVITY_AGENTAPI_EXE,
      env,
    });

  async function tryStart() {
    if (stopped || mailroom || starting) return false;
    const ready = readSetup(dir);
    if (!ready) return false;
    starting = true;
    try {
      const { config, robot, inboxSubscription, directorySubscription } = ready;
      const readTopics = topicsReader(dir, config);
      let usePubsub = pubsub;
      let useTokens = tokens;
      let useCerts = certs;
      if (!usePubsub || !useTokens || !useCerts) {
        const { createPubSub } = await import('../../core/pubsub.js');
        const { createTokenHelper } = await import('../../core/gcloud-tokens.js');
        const { googleCerts } = await import('../../core/account-proof.js');
        if (stopped) return false;
        useTokens ??= createTokenHelper({ env });
        usePubsub ??= (makePubSub ?? createPubSub)({
          project: config.project,
          account: config.account,
          impersonate: robot ?? undefined,
          tokens: useTokens,
        });
        useCerts ??= googleCerts();
      }
      if (stopped) return false;

      const identity = identityReader(dir);
      const address = `${config.person}/${config.machine}/${HARNESS}`;
      const fallback = () => fallbackOf(home);
      store = openStore(path.join(dir, STORE_FILE));
      mailroom = startMailroom({
        store,
        identity,
        project: config.project,
        address,
        account: config.account,
        robot,
        pubsub: usePubsub,
        tokens: useTokens,
        inboxSubscription,
        directorySubscription,
        certs: useCerts,
        fallback,
        onLogin: (_problem, line) => log(`heyfleet antigravity mailroom: ${line}`),
        ...mailroomOptions,
        onError,
        topics: readTopics,
      });
      waker = startAntigravityWaker({
        store,
        lease: mailroom.lease,
        checkChat: resolvedCheck,
        sendMessage: resolvedSend,
        everyMs: wakeEveryMs,
        log,
        onError: mailroomOptions.onError ?? problemLines({ ...lines, what: 'waking chats failed' }),
        fallback,
      });
      if (setupTimer) {
        clearInterval(setupTimer);
        setupTimer = null;
      }
      return true;
    } finally {
      starting = false;
    }
  }

  const startedNow = await tryStart();
  if (!startedNow && !stopped) {
    log(`heyfleet antigravity mailroom: not set up yet; run heyfleet setup --harness ${HARNESS}`);
    setupTimer = setInterval(() => {
      tryStart().catch((error) => {
        try {
          onError(error);
        } catch {
          // ignore
        }
      });
    }, setupPollMs);
    setupTimer.unref?.();
  }

  return {
    on: true,
    get ready() {
      return mailroom !== null;
    },
    get mailroom() {
      return mailroom;
    },
    stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        stopped = true;
        if (setupTimer) {
          clearInterval(setupTimer);
          setupTimer = null;
        }
        const wakerStopping = stopWaker() ?? Promise.resolve();
        waker = null;
        const mailroomStopping = mailroom ? mailroom.stop() : Promise.resolve();
        mailroom = null;
        const waitAbort = new AbortController();
        try {
          await Promise.race([
            Promise.allSettled([mailroomStopping, wakerStopping]),
            delay(STOP_WAIT_MS, undefined, { ref: false, signal: waitAbort.signal }).catch(() => {}),
          ]);
        } finally {
          waitAbort.abort();
        }
        if (store) {
          const s = store;
          store = null;
          s.close();
        }
      })();
      return stopping;
    },
  };
}

if (import.meta.main) {
  const handle = await startAntigravityMailroom({ home: os.homedir(), env: process.env }).catch((error) => {
    process.stderr.write(`heyfleet antigravity mailroom: ${startProblem(error, HARNESS)}\n`);
    process.exit(1);
  });
  if (!handle.on) {
    process.exit(0);
  }
  // Keep the sidecar alive (also while waiting for setup, since timers are unreffed).
  const keepAlive = setInterval(() => {}, 60 * 60 * 1000);
  let exiting = false;
  const shutdown = () => {
    if (exiting) return;
    exiting = true;
    clearInterval(keepAlive);
    handle.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, shutdown);
  }
}
