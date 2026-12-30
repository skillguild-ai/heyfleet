// The mailroom runner (docs/design.md "Mailroom: one per identity"; spec
// message-delivery "One mailroom per identity").
//
// It runs inside a process of the identity (the tool server of a chat, for
// Claude Code and Copilot; for Codex the plugin's mailroom process too, with
// the tool servers as standbys, since 2026-12-27). It takes the lease when it is free; while it holds
// it, it is the identity's one mailroom and runs, under the lease:
// - the receive loop on the inbox subscription (core/receive.js runInbox);
// - the directory, read again and again (core/directory.js readDirectory); first
//   sought back, once, when an older program stored a card without its words;
// - the card refresh (startCardRefresh), recording each card it publishes as
//   setup does (recordPublishedCard), so setup and doctor see it;
// - the outbox drain (core/outbox.js runOutbox, with core/publisher.js), at
//   once on kick(), when polling sees a new pending row, and over every
//   pending row each retryMs, so deferred rows are tried again.
// When another process takes the lease over, everything stops at once (the
// lease's own checks throw before any pull, publish, commit or ack), and the
// runner goes back to standby, trying to take the lease again every
// acquireEveryMs. So when the mailroom's process crashes, another runner
// takes over after about takeoverMs plus acquireEveryMs (about a minute).
// stop() ends it all and releases the lease, so another process can take it
// at once.
//
// A try that gets no Google token (a TokenError) never reaches onError. The
// inbox pulls that get none are counted, and onLogin is told once when the
// login fails and once when it works again (core/login.js). The
// other loops are not counted: they often wait for the same gcloud run.
// onWorks is told each time Google has answered an inbox pull, and each time
// another process holds the lease, so that there is nothing to do here.
// standby, when given, keeps the runner a standby while it returns true: it
// takes no lease then (onWorks is told, as when another process holds it),
// and a runner that holds the lease gives it up within about acquireEveryMs
// (the Codex tool servers, while the plugin's mailroom process runs;
// 2026-12-27).

import timersPromises from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Lease, LEASE_LOST, DEFAULT_TAKEOVER_MS, DEFAULT_RENEW_MS } from './lease.js';
import { bindPubSub, pin } from './pinned.js';
import { runInbox } from './receive.js';
import { isTokenError, watchLogin } from './login.js';
import { readDirectory, startCardRefresh, cardKeys, missesWords, DIRECTORY_SEEK_BACK_MS } from './directory.js';
import { friendCode } from './friend-code.js';
import { resolveIdentity } from './identity.js';
import { runOutbox } from './outbox.js';
import { createPublisher } from './publisher.js';
import { resolveOwnVersion } from './version.js';
import { backoffMs, MESSAGES_TOPIC, DIRECTORY_TOPIC, requireTopics } from './pubsub.js';

const isLost = (error) => error?.code === LEASE_LOST;

function quietly(fn, ...args) {
  try {
    fn?.(...args);
  } catch {
    // a failing callback stops nothing
  }
}

// A sleep that ends early when the signal aborts, and never throws. The timer
// is looked up at each call, not imported by name, so that a test which puts
// Node's timers on its own clock holds these pauses too, like every other wait
// of the runner and of its lease (2026-12-29).
const pause = (ms, signal) => timersPromises.setTimeout(Math.max(0, ms), undefined, { signal, ref: false }).catch(() => {});

export function startMailroom({
  store,
  identity,
  project,
  address,
  account,
  robot = null,
  pubsub,
  tokens,
  inboxSubscription,
  directorySubscription,
  messagesTopic = MESSAGES_TOPIC,
  directoryTopic = DIRECTORY_TOPIC,
  topics,
  certs,
  clock = Date.now,
  leaseClock = Date.now,
  holder,
  takeoverMs = DEFAULT_TAKEOVER_MS,
  renewMs = DEFAULT_RENEW_MS,
  acquireEveryMs = 15000,
  pollMs = 500,
  retryMs = 30000,
  minEmptyGapMs = 5000,
  loginTries,
  onError: tellError,
  onLogin,
  onWorks,
  onState,
  fallback,
  standby,
  version,
  versionBaseUrl,
} = {}) {
  const ownVersion = resolveOwnVersion({ version, versionBaseUrl });
  const resolveTopics =
    typeof topics === 'function'
      ? () => requireTopics(topics())
      : () => requireTopics({ messagesTopic, directoryTopic });
  // Validate the topic pair before creating the lease or starting any loop.
  let lastDirectoryTopic = resolveTopics().directoryTopic;

  const label = robot ?? account;
  let state = null;
  let stopped = false;
  let session = null; // the AbortController of the active run
  let wake = null; // resolves the standby or outbox wait early
  let kicked = false;
  const pendingRefreshes = new Set();

  const onError = (error) => {
    if (!isTokenError(error)) tellError?.(error);
  };

  // A standby that cannot say counts as no standby: the lease still keeps one mailroom.
  const inStandby = () => {
    try {
      return standby?.() === true;
    } catch {
      return false;
    }
  };

  const stopAll = new AbortController();
  const lease = new Lease(store, { ...(holder ? { holder } : {}), takeoverMs, renewMs, clock: leaseClock, onLost: () => session?.abort() });
  const login = watchLogin({ lease, clock, tries: loginTries, onLogin });

  function setState(next) {
    if (state === next) return;
    state = next;
    quietly(onState, next);
  }

  function nudge() {
    const resolve = wake;
    wake = null;
    resolve?.();
  }

  // Waits ms, or until kick() or stop().
  function waitOrKick(ms, signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms));
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        if (wake === done) wake = null;
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
      wake = done;
      if (kicked || signal?.aborted) done();
    });
  }

  // core/pubsub.js runs the guard when it has the token, before the request.
  // The caller's own guard comes last: its lease check stays the last step.
  function watched(client) {
    const withLogin = (opts) => ({
      ...opts,
      guard: () => {
        login.works();
        opts?.guard?.();
      },
    });
    return {
      publish: (topic, messages, opts) => client.publish(topic, messages, withLogin(opts)),
      pull: (subscription, opts) => client.pull(subscription, withLogin(opts)),
      acknowledge: (subscription, ackIds, opts) => client.acknowledge(subscription, ackIds, withLogin(opts)),
      seek: (subscription, time, opts) => client.seek(subscription, time, withLogin(opts)),
    };
  }

  async function inboxLoop(signal, client) {
    const pull = async (...args) => {
      let batch;
      try {
        batch = await client.pull(...args);
      } catch (error) {
        if (isTokenError(error)) login.failed(error);
        throw error;
      }
      quietly(onWorks);
      return batch;
    };
    await runInbox({
      lease,
      pubsub: { ...client, pull },
      subscription: inboxSubscription,
      identity,
      clock,
      certs,
      minEmptyGapMs,
      signal,
      sleep: (ms) => pause(ms, signal),
      onError,
      fallback,
    });
  }

  async function directoryLoop(signal, client) {
    let errors = 0;
    let looked = false;
    while (!signal.aborted) {
      try {
        if (!looked && missesWords(store, clock())) {
          await bindPubSub(client, pin(lease)).seek(directorySubscription, clock() - DIRECTORY_SEEK_BACK_MS);
        }
        looked = true;
        await readDirectory({ lease, pubsub: client, subscription: directorySubscription, clock, minEmptyGapMs, signal, sleep: (ms) => pause(ms, signal) });
        errors = 0;
        await pause(minEmptyGapMs, signal);
      } catch (error) {
        if (isLost(error)) throw error;
        if (error?.code === 'ABORTED') return;
        quietly(onError, error);
        if (signal.aborted) return;
        await pause(backoffMs(errors), signal);
        errors += 1;
      }
    }
  }

  const currentCode = () => {
    const current = resolveIdentity(identity);
    return friendCode({ id: current.id, ...cardKeys(current) });
  };

  async function outboxLoop(signal, refresh, client, checkConfig) {
    const handler = createPublisher({
      lease,
      identity,
      pubsub: client,
      account,
      robot,
      tokens,
      clock,
      topic: () => checkConfig().messagesTopic,
      version: ownVersion,
    });
    const newest = store.db.prepare(`SELECT max(seq) AS seq FROM outbox WHERE status = 'pending'`);
    let seen = 0;
    let lastMessagesTopic;
    let lastCode = currentCode();
    let lastFull = -Infinity;
    let errors = 0;
    while (!signal.aborted) {
      const code = currentCode();
      if (code !== lastCode) {
        lastCode = code;
        refresh.kick();
      }
      try {
        const current = checkConfig();
        if (current.directoryTopic !== lastDirectoryTopic) {
          lastDirectoryTopic = current.directoryTopic;
          refresh.kick();
        }
        // A row deferred because the messages topic changed goes again within
        // one poll, not after retryMs: one extra drain for each change.
        if (lastMessagesTopic !== undefined && current.messagesTopic !== lastMessagesTopic) kicked = true;
        lastMessagesTopic = current.messagesTopic;
      } catch (error) {
        quietly(onError, error);
        return;
      }
      let pending = 0;
      try {
        pending = newest.get().seq ?? 0;
        // Intervals run on real elapsed time; `clock` is for message times.
        const due = performance.now() - lastFull >= retryMs;
        if (kicked || pending > seen || (due && pending > 0)) {
          kicked = false;
          await runOutbox(lease, handler);
          seen = pending;
          lastFull = performance.now();
        }
        errors = 0;
      } catch (error) {
        if (isLost(error) || signal.aborted) throw error;
        quietly(onError, error);
        await pause(backoffMs(errors), signal);
        errors += 1;
        if (pending > 0) kicked = true;
        continue;
      }
      await waitOrKick(Math.min(pollMs, retryMs), signal);
    }
  }

  // Runs everything while the lease is held; returns when it is lost, config
  // becomes invalid/mismatched, or the runner stops.
  async function runActive() {
    session = new AbortController();
    const { signal } = session;
    const onStop = () => session.abort();
    stopAll.signal.addEventListener('abort', onStop, { once: true });
    let configBroken = false;
    let yielded = false;
    const yieldTimer = standby
      ? setInterval(() => {
          if (inStandby()) {
            yielded = true;
            session?.abort();
          }
        }, acquireEveryMs)
      : null;
    yieldTimer?.unref?.();
    const checkConfig = () => {
      try {
        return resolveTopics();
      } catch (error) {
        configBroken = true;
        session?.abort();
        // The publisher reads the topic while store.db holds the write lock.
        // A release then would wait on our own lock, so
        // it runs right after that transaction has rolled back.
        if (store.db.isTransaction) queueMicrotask(() => lease.release());
        else lease.release();
        throw error;
      }
    };
    const guardedPubsub = watched(bindPubSub(pubsub, checkConfig));
    login.begin();
    setState('active');
    const refresh = startCardRefresh({
      lease,
      pubsub: guardedPubsub,
      identity,
      address,
      account: label,
      topic: () => checkConfig().directoryTopic,
      project,
      clock,
      onError,
      version: ownVersion,
    });
    const guard = (loop) =>
      loop(signal).catch((error) => {
        if (!isLost(error)) quietly(onError, error);
        session.abort(); // a loop that ends takes the others with it
      });
    try {
      await Promise.all([
        guard((s) => inboxLoop(s, guardedPubsub)),
        guard((s) => directoryLoop(s, guardedPubsub)),
        guard((s) => outboxLoop(s, refresh, guardedPubsub, checkConfig)),
      ]);
    } finally {
      const refreshDone = refresh.stop();
      pendingRefreshes.add(refreshDone);
      refreshDone.finally(() => pendingRefreshes.delete(refreshDone));
      stopAll.signal.removeEventListener('abort', onStop);
      session = null;
      if (yieldTimer) clearInterval(yieldTimer);
      if (configBroken || yielded) lease.release();
    }
  }

  async function main() {
    while (!stopped) {
      let configOk = true;
      try {
        lastDirectoryTopic = resolveTopics().directoryTopic;
      } catch (error) {
        configOk = false;
        quietly(onError, error);
      }
      let got = false;
      if (configOk && inStandby()) {
        quietly(onWorks);
      } else if (configOk) {
        try {
          got = lease.tryAcquire();
          if (!got) quietly(onWorks);
        } catch (error) {
          quietly(onError, error);
        }
      }
      if (got) {
        kicked = true; // look at the outbox at once
        await runActive();
        if (stopped) break;
      }
      setState('standby');
      kicked = false;
      await waitOrKick(acquireEveryMs, stopAll.signal);
    }
  }

  setState('standby');
  const running = main();

  return {
    lease,
    get state() {
      return state;
    },
    kick() {
      if (stopped) return;
      kicked = true;
      nudge();
    },
    async stop() {
      if (!stopped) {
        stopped = true;
        stopAll.abort();
        session?.abort();
        nudge();
        lease.release();
      }
      await running;
      await Promise.all([...pendingRefreshes]);
      setState('stopped');
    },
  };
}
