#!/usr/bin/env node
// The Antigravity plugin's mailroom sidecar (issue 31; design.md, the
// Antigravity row of the wake table and "Each plugin": Antigravity).
//
// Started by the Antigravity desktop app via sidecar.json -> start.sh (running
// system Node 26 from ~/.agent-msg/antigravity/node-path). Runs while the app
// runs, even with no chat open. Holds the mailroom lease, pulls inbox and
// directory, drains the outbox, refreshes the card, and wakes open chats for
// wake-on notices.
//
// Off under any ORCA_* variable (checked first, before opening anything).
// Until setup has run (identity.json + config.json), logs one line and waits
// without creating files or exiting in a restart loop.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sidecarOn } from '../../scripts/gate.js';
import { HARNESS, antigravityDir, fallbackOf } from '../../scripts/config.js';
import { identityReader, loadOrCreateIdentity, IDENTITY_FILE } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { idText } from '../../core/friends.js';
import { startMailroom } from '../../core/mailroom.js';
import { topicsReader } from '../../core/pubsub.js';
import { startAntigravityWaker, conversationChecker, agentapiSender } from './waker.js';

const CONFIG_FILE = 'config.json';
const STORE_FILE = 'store.db';
const STOP_WAIT_MS = 5000;

function readSetup(dir) {
  if (!fs.existsSync(path.join(dir, IDENTITY_FILE)) || !fs.existsSync(path.join(dir, CONFIG_FILE))) return null;
  const config = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
  return { config, initial: loadOrCreateIdentity(dir) };
}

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
      const { config, initial } = ready;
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
          impersonate: config.robot ?? undefined,
          tokens: useTokens,
        });
        useCerts ??= googleCerts();
      }
      if (stopped) return false;

      const identity = identityReader(dir);
      const address = `${config.person}/${config.machine}/${HARNESS}`;
      const robot = config.robot ?? null;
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
        inboxSubscription: `inbox-${idText(initial.id)}`,
        directorySubscription: `dir-${idText(initial.id)}`,
        certs: useCerts,
        fallback,
        onError: (error) => log(`agent-msg antigravity mailroom: ${error?.message ?? error}`),
        ...mailroomOptions,
        topics: readTopics,
      });
      waker = startAntigravityWaker({
        store,
        lease: mailroom.lease,
        checkChat: resolvedCheck,
        sendMessage: resolvedSend,
        everyMs: wakeEveryMs,
        log,
        onError: mailroomOptions.onError,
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
    log(`agent-msg antigravity mailroom: not set up yet; run agent-msg setup --harness ${HARNESS}`);
    setupTimer = setInterval(() => {
      tryStart().catch((error) => {
        try {
          mailroomOptions.onError?.(error);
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
  const handle = await startAntigravityMailroom({ home: os.homedir(), env: process.env });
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
