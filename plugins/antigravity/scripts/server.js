#!/usr/bin/env node
// The Antigravity plugin's stdio MCP tool server (docs/design.md
// "Each plugin": Antigravity, Tools).
//
// On only in the Antigravity desktop app (gate.js toolServerOn: parent is
// Antigravity.app's language_server and no Orca chat/terminal marker). Off: serves MCP
// with no tools, opens nothing, writes nothing, takes no lease.
//
// Unlike Claude Code and Codex, the Antigravity sidecar runs the mailroom
// (puller + waker). This tool server never pulls inbox/directory and never
// sends wakes. When an outbox-writing call (send, friends add) runs while no
// sidecar holds the lease (for example during a sidecar restart), this server
// takes the lease only for that caller's own outbox row, drains only that row,
// and releases the lease at once — and always by the call deadline
// (submitTimeoutMs), even if the publish is still unresolved.
//
// Which chat calls comes only from the PreToolUse hook's one-time chat_ticket
// in the tool arguments; undocumented _meta fields are never read.

import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { toolServerOn, parentExecutable as executableOf } from './gate.js';
import { HARNESS, antigravityDir, fallbackOf } from './config.js';
import { NO_CALLER, STORE_FILE, notSetUpText, packageVersion, readSetupConfig, chatsLog, chatsLogReader, servedTools, servedResources, mcpAnswer } from '../core/tool-server.js';
import { choiceOn } from '../core/views.js';
import { identityReader } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { Lease, DEFAULT_TAKEOVER_MS, DEFAULT_RENEW_MS } from '../core/lease.js';
import { runOutboxRequest } from '../core/outbox.js';
import { createPublisher } from '../core/publisher.js';
import { bindPubSub } from '../core/pinned.js';
import { topicsReader } from '../core/pubsub.js';
import { createTools } from '../core/tools.js';
import { antigravityChatTitles } from '../core/antigravity-titles.js';
import { redeemTicket } from '../core/chats.js';
import { serveMcp } from '../core/mcp.js';
import { startProblem } from '../core/problems.js';

export async function startAntigravityToolServer({
  home = os.homedir(),
  env = process.env,
  parentExecutable = null,
  input,
  output,
  pubsub,
  makePubSub,
  tokens,
  certs,
  clock = Date.now,
  submitTimeoutMs = 10000,
  pollMs = 50,
  takeoverMs = DEFAULT_TAKEOVER_MS,
  renewMs = DEFAULT_RENEW_MS,
  leaseRetryMs = 100,
  onCall,
  choice,
  // The rows of the panel show the title under which the app lists each
  // chat, read from the app's own file (2026-12-28).
  chatTitles = antigravityChatTitles({ home }),
} = {}) {
  const version = packageVersion();
  const offersChoice = choiceOn(HARNESS, choice);
  if (!toolServerOn({ env, parentExecutable })) {
    const served = serveMcp({ input, output, server: { name: 'heyfleet', version }, tools: [] });
    return { on: false, closed: served.closed, tools: null };
  }

  const dir = antigravityDir(home);
  const ready = readSetupConfig(dir);
  let store = null;
  let tools = null;
  let identity = null;
  let readTopics = null;
  let usePubsub = pubsub;
  let stopped = false;
  let kickedRequestId = null;
  const activeReleases = new Set();

  // Manages a transient, call-scoped lease that drains ONLY `requestId` when
  // no other holder (such as the sidecar) holds the lease, releasing it as
  // soon as the row completes or at the call deadline — whichever comes first.
  function startRequestDrain(requestId) {
    if (stopped || !store || !usePubsub || !requestId) return () => {};
    let finished = false;
    let activeLease = null;
    let started = false;
    let retryTimer = null;
    let deadlineTimer = null;

    const releaseNow = () => {
      if (finished) return;
      finished = true;
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (activeLease) {
        const lease = activeLease;
        activeLease = null;
        lease.release();
      }
      activeReleases.delete(releaseNow);
    };

    const tryAcquireAndDrain = () => {
      if (finished || stopped || started) return;
      try {
        readTopics();
      } catch {
        return;
      }
      const lease = new Lease(store, { takeoverMs, renewMs });
      if (!lease.tryAcquire()) {
        lease.release();
        return;
      }
      started = true;
      activeLease = lease;
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      const guardedPubsub = bindPubSub(usePubsub, () => {
        readTopics();
      });
      const handler = createPublisher({
        lease,
        identity,
        pubsub: guardedPubsub,
        account: ready.config.account,
        robot: ready.robot,
        tokens,
        clock,
        topic: () => readTopics().messagesTopic,
      });
      // Detached after deadline/release: if the publish resolves late, the
      // lease is already released so lease.commit throws LEASE_LOST and writes
      // nothing to store.db.
      runOutboxRequest(lease, requestId, handler)
        .catch(() => {})
        .finally(() => {
          if (activeLease === lease) activeLease = null;
          lease.release();
        });
    };

    activeReleases.add(releaseNow);
    tryAcquireAndDrain();
    if (!started && !finished) {
      retryTimer = setInterval(tryAcquireAndDrain, leaseRetryMs);
      retryTimer.unref?.();
    }
    deadlineTimer = setTimeout(releaseNow, Math.max(0, submitTimeoutMs));
    deadlineTimer.unref?.();
    return releaseNow;
  }

  if (ready) {
    const { config, robot } = ready;
    readTopics = topicsReader(dir, config);
    usePubsub =
      pubsub ??
      makePubSub?.({
        project: config.project,
        account: config.account,
        impersonate: robot ?? undefined,
        tokens,
      });
    identity = identityReader(dir);
    const address = `${config.person}/${config.machine}/${HARNESS}`;
    const fallback = () => fallbackOf(home);
    store = openStore(path.join(dir, STORE_FILE));
    const log = chatsLog(dir);
    tools = createTools({
      store,
      identity,
      address,
      account: config.account,
      robot,
      submitTimeoutMs,
      pollMs,
      fallback,
      log,
      readChatsLog: chatsLogReader(dir),
      clock,
      kick: (requestId) => {
        kickedRequestId = typeof requestId === 'string' && requestId !== '' ? requestId : null;
      },
      checkConfig: readTopics,
      home,
      choice: offersChoice,
      chatTitles,
    });
  }

  const notSetUp = notSetUpText(HARNESS);
  const definitions = servedTools(HARNESS, offersChoice).map((definition) => ({
    ...definition,
    call: async (rawInput) => {
      if (!tools) return { text: notSetUp, isError: true };
      const { chat_ticket: ticket, ...args } = rawInput && typeof rawInput === 'object' ? rawInput : {};
      const chat = NO_CALLER.has(definition.name) ? undefined : redeemTicket(store, ticket);
      kickedRequestId = null;
      const callPromise = tools[definition.name](args, { chat });
      // core/tools.js calls kick(requestId) synchronously before its first await.
      const requestId = kickedRequestId;
      kickedRequestId = null;
      const releaseDrain = requestId ? startRequestDrain(requestId) : null;
      let result;
      try {
        result = await callPromise;
      } finally {
        releaseDrain?.();
      }
      try {
        onCall?.({ tool: definition.name, chat, result });
      } catch {
        // a failing callback changes nothing for the call
      }
      return mcpAnswer(definition.name, result);
    },
  }));

  const releaseAll = () => {
    stopped = true;
    for (const releaseNow of [...activeReleases]) releaseNow();
  };
  const served = serveMcp({
    input,
    output,
    server: { name: 'heyfleet', version },
    tools: definitions,
    resources: servedResources(HARNESS, offersChoice),
    onInputEnd: releaseAll,
  });
  const closed = served.closed.then(async () => {
    releaseAll();
    store?.close();
  });
  return { on: true, closed, tools };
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
  const server = await startAntigravityToolServer({
    home,
    env,
    parentExecutable: parent,
    input,
    output,
    makePubSub,
    tokens,
    certs,
  });
  await Promise.race([server.closed, inputEnded.then(() => delay(5000, undefined, { ref: false }))]);
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`heyfleet tool server: ${startProblem(error, HARNESS)}\n`);
      process.exit(1);
    },
  );
}
