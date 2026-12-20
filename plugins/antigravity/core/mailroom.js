// The mailroom runner (design.md "Mailroom: one per identity"; spec
// message-delivery "One mailroom per identity"; issue 14).
//
// It runs inside a process of the identity (the tool server of a chat, for
// Claude Code and Codex). It takes the lease when it is free; while it holds
// it, it is the identity's one mailroom and runs, under the lease:
// - the receive loop on the inbox subscription (core/receive.js runInbox);
// - the directory, read again and again (core/directory.js readDirectory);
// - the card refresh (startCardRefresh), recording each card it publishes as
//   setup does (recordPublishedCard), so setup and doctor see it;
// - the outbox drain (core/outbox.js runOutbox, with core/publisher.js), at
//   once on kick(), when polling sees a new pending row, and over every
//   pending row each retryMs, so deferred rows are tried again.
// When another process takes the lease over, everything stops at once (the
// lease's own checks throw before any pull, publish, commit or ack), and the
// runner goes back to standby, trying to take the lease again every
// acquireEveryMs. So when the mailroom's chat closes, another chat's runner
// takes over within takeoverMs plus acquireEveryMs (under a minute).
// stop() ends it all and releases the lease, so another process can take it
// at once.

import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Lease, LEASE_LOST } from './lease.js';
import { runInbox } from './receive.js';
import { readDirectory, startCardRefresh, cardKeys } from './directory.js';
import { friendCode } from './friend-code.js';
import { resolveIdentity } from './identity.js';
import { runOutbox } from './outbox.js';
import { createPublisher } from './publisher.js';
import { backoffMs } from './pubsub.js';

const isLost = (error) => error?.code === LEASE_LOST;

function quietly(fn, ...args) {
  try {
    fn?.(...args);
  } catch {
    // a failing callback stops nothing
  }
}

// A sleep that ends early when the signal aborts, and never throws.
const pause = (ms, signal) => delay(Math.max(0, ms), undefined, { signal, ref: false }).catch(() => {});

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
  certs,
  clock = Date.now,
  holder,
  takeoverMs = 45000,
  renewMs = 15000,
  acquireEveryMs = 15000,
  pollMs = 500,
  retryMs = 30000,
  minEmptyGapMs = 5000,
  onError,
  onState,
  fallback,
  botFather,
} = {}) {
  const label = robot ?? account;
  let state = null;
  let stopped = false;
  let session = null; // the AbortController of the active run
  let wake = null; // resolves the standby or outbox wait early
  let kicked = false;

  const stopAll = new AbortController();
  const lease = new Lease(store, { ...(holder ? { holder } : {}), takeoverMs, renewMs, onLost: () => session?.abort() });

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

  async function inboxLoop(signal) {
    await runInbox({
      lease,
      pubsub,
      subscription: inboxSubscription,
      identity,
      clock,
      certs,
      minEmptyGapMs,
      signal,
      sleep: (ms) => pause(ms, signal),
      onError,
      fallback,
      botFather,
    });
  }

  async function directoryLoop(signal) {
    let errors = 0;
    while (!signal.aborted) {
      try {
        await readDirectory({ lease, pubsub, subscription: directorySubscription, clock, minEmptyGapMs, signal, sleep: (ms) => pause(ms, signal) });
        errors = 0;
        await pause(minEmptyGapMs, signal);
      } catch (error) {
        if (isLost(error)) throw error;
        quietly(onError, error);
        await pause(backoffMs(errors), signal);
        errors += 1;
      }
    }
  }

  const currentCode = () => {
    const current = resolveIdentity(identity);
    return friendCode({ id: current.id, ...cardKeys(current) });
  };

  async function outboxLoop(signal, refresh) {
    const handler = createPublisher({ lease, identity, pubsub, account, robot, tokens, clock });
    const newest = store.db.prepare(`SELECT max(seq) AS seq FROM outbox WHERE status = 'pending'`);
    let seen = 0;
    let lastCode = currentCode();
    let lastFull = -Infinity;
    let errors = 0;
    while (!signal.aborted) {
      const code = currentCode();
      if (code !== lastCode) {
        lastCode = code;
        refresh.kick();
      }
      const pending = newest.get().seq ?? 0;
      // Intervals run on real elapsed time; `clock` is for message times.
      const due = performance.now() - lastFull >= retryMs;
      if (kicked || pending > seen || (due && pending > 0)) {
        kicked = false;
        seen = pending;
        lastFull = performance.now();
        try {
          await runOutbox(lease, handler);
          errors = 0;
        } catch (error) {
          if (isLost(error)) throw error;
          quietly(onError, error);
          await pause(backoffMs(errors), signal);
          errors += 1;
          continue;
        }
      }
      await waitOrKick(Math.min(pollMs, retryMs), signal);
    }
  }

  // Runs everything while the lease is held; returns when it is lost or the
  // runner stops.
  async function runActive() {
    session = new AbortController();
    const { signal } = session;
    const onStop = () => session.abort();
    stopAll.signal.addEventListener('abort', onStop, { once: true });
    setState('active');
    const refresh = startCardRefresh({
      lease,
      pubsub,
      identity,
      address,
      account: label,
      project,
      clock,
      onError,
    });
    const guard = (loop) =>
      loop(signal).catch((error) => {
        if (!isLost(error)) quietly(onError, error);
        session.abort(); // a loop that ends takes the others with it
      });
    try {
      await Promise.all([guard(inboxLoop), guard(directoryLoop), guard((s) => outboxLoop(s, refresh))]);
    } finally {
      refresh.stop();
      stopAll.signal.removeEventListener('abort', onStop);
      session = null;
    }
  }

  async function main() {
    while (!stopped) {
      let got = false;
      try {
        got = lease.tryAcquire();
      } catch (error) {
        quietly(onError, error);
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
      setState('stopped');
    },
  };
}
