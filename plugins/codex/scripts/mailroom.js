// The Codex mailroom's background process (docs/design.md, the Codex row of
// the wake table; spec harness-plugins "Codex plugin in the Codex app").
//
// The Codex app ends a chat's tool servers when it unloads the chat, which it
// does 3 hours after a chat went off screen (seen 2026-12-27). So the mailroom
// and the waker run here, in one process that lives as long as the app's
// `codex app-server` that it belongs to, also with no chat loaded:
//
//   node scripts/mailroom.js --app-server <pid>
//
// A tool server that is on starts it (server.js) when none runs, with its own
// Node and environment; <pid> is the tool server's parent.
// - It checks the gate again before it opens anything (gate.js toolServerOn,
//   with the executable of <pid>), and ends when the app is not set up.
// - One process per identity: the state row PROCESS_KEY, claimed in one
//   transaction when it is missing or its heartbeat is PROCESS_STALE_MS old,
//   renewed every PROCESS_RENEW_MS while it is still this process's own. A
//   process that cannot claim it ends at once; one that finds it taken by
//   another at a renewal stops.
// - The mailroom and the waker are those of the tool server: core's
//   startMailroom under the lease, and startWaker of waker.js with the app's
//   own codex. The tool servers stay standbys under the same lease.
// - It ends when <pid> is gone (a look every 2 s with signal 0, and every 30 s
//   the executable and start time from ps, so a reused pid does not keep it
//   running), and on SIGTERM, SIGINT or SIGHUP: the waker stops first (a
//   `codex queue` in flight is killed, an uncertain outcome), then the
//   mailroom, which releases the lease; then the row is deleted, if it is
//   still its own, and the store is closed.
// It listens on no network port, and writes nothing to stdout.

import os from 'node:os';
import path from 'node:path';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { toolServerOn, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue } from './waker.js';
import { chatOpener } from './opener.js';
import { fallbackOf } from './config.js';
import { heyfleetDir, identityReader } from '../core/identity.js';
import { STORE_FILE, problemLines, readSetup, packageVersion } from '../core/tool-server.js';
import { openStore, inTransaction } from '../core/store.js';
import { startMailroom } from '../core/mailroom.js';
import { topicsReader } from '../core/pubsub.js';
import { startProblem } from '../core/problems.js';

const HARNESS = 'codex';
export const PROCESS_KEY = 'codex-mailroom-process';
export const PROCESS_RENEW_MS = 15_000;
export const PROCESS_STALE_MS = 45_000;
const WATCH_EVERY_MS = 2000;
const LOOK_CLOSER_MS = 30_000;
const STOP_WAIT_MS = 5000;
const SCRIPT = fileURLToPath(import.meta.url);
const PLUGIN_DIR = path.dirname(path.dirname(SCRIPT));

const isPid = (pid) => Number.isInteger(pid) && pid > 0;

export function readMailroomProcess(store) {
  const raw = store.getState(PROCESS_KEY);
  if (!raw) return null;
  try {
    const row = JSON.parse(raw);
    return row && typeof row.token === 'string' && Number.isFinite(row.at) ? row : null;
  } catch {
    return null;
  }
}

// Less than staleMs away, either way: a clock set back makes a row look gone,
// and the process whose row it was then finds it taken and ends.
const current = (row, now, staleMs) => row !== null && Math.abs(now - row.at) < staleMs;

export function mailroomProcessRunning(store, { now = Date.now(), staleMs = PROCESS_STALE_MS } = {}) {
  return current(readMailroomProcess(store), now, staleMs);
}

function quietly(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// The start time of process pid as ps gives it, or null.
function startedAt(pid) {
  return quietly(() => {
    const result = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const text = result.status === 0 && !result.error ? result.stdout.trim() : '';
    return text === '' ? null : text;
  }) ?? null;
}

// Whether process pid still runs, and is still the one seen at the start.
export function appServerWatch(pid, { executable, clock = Date.now, lookCloserMs = LOOK_CLOSER_MS } = {}) {
  const started = startedAt(pid);
  let lookedAt = clock();
  return () => {
    try {
      process.kill(pid, 0);
    } catch {
      return false; // ESRCH: gone; EPERM: another user's process now has the pid
    }
    if (Math.abs(clock() - lookedAt) < lookCloserMs) return true;
    lookedAt = clock();
    if (executableOf(pid) !== executable) return false;
    return started === null || startedAt(pid) === started;
  };
}

export async function startCodexMailroom({
  home = os.homedir(),
  env = process.env,
  appServerPid,
  parentExecutable,
  alive,
  watchEveryMs = WATCH_EVERY_MS,
  renewMs = PROCESS_RENEW_MS,
  staleMs = PROCESS_STALE_MS,
  clock = Date.now,
  pid = process.pid,
  version = packageVersion(),
  pubsub,
  makePubSub,
  tokens,
  certs,
  queue,
  opener = null,
  wakeEveryMs = 1000,
  holdMs,
  log = (line) => process.stderr.write(`${line}\n`),
  mailroom: mailroomOptions = {},
} = {}) {
  const idle = (reason) => ({ on: reason !== 'off', running: false, reason, mailroom: null, ended: Promise.resolve(reason), stop: async () => {} });
  if (!isPid(appServerPid) || !toolServerOn({ env, parentExecutable })) return idle('off');
  const dir = heyfleetDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) return idle('not-set-up');

  const store = openStore(path.join(dir, STORE_FILE));
  const token = randomBytes(8).toString('hex');
  const own = (row) => row?.token === token;
  const write = (at) => store.setState(PROCESS_KEY, JSON.stringify({ pid, token, version, appServer: appServerPid, at }));
  let claimed;
  try {
    claimed = inTransaction(store, () => {
      const now = clock();
      if (current(readMailroomProcess(store), now, staleMs)) return false;
      write(now);
      return true;
    });
  } catch (error) {
    store.close();
    throw error;
  }
  if (!claimed) {
    store.close();
    return idle('already-running');
  }

  const { config, robot, inboxSubscription, directorySubscription } = ready;
  const usePubsub =
    pubsub ??
    makePubSub?.({ project: config.project, account: config.account, impersonate: robot ?? undefined, tokens });
  const lines = { harness: HARNESS, from: 'heyfleet codex mailroom', write: (line) => log(line.trimEnd()) };
  const fallback = () => fallbackOf(home);
  const mailroom = startMailroom({
    store,
    identity: identityReader(dir),
    project: config.project,
    address: `${config.person}/${config.machine}/${HARNESS}`,
    account: config.account,
    robot,
    pubsub: usePubsub,
    tokens,
    inboxSubscription,
    directorySubscription,
    certs,
    fallback,
    onLogin: (_problem, line) => log(`heyfleet codex mailroom: ${line}`),
    ...mailroomOptions,
    onError: mailroomOptions.onError ?? problemLines(lines),
    topics: topicsReader(dir, config),
  });
  const waker = startWaker({
    store,
    lease: mailroom.lease,
    queue: queue ?? codexQueue(parentExecutable),
    opener,
    everyMs: wakeEveryMs,
    holdMs,
    log,
    onError: mailroomOptions.onError ?? problemLines({ ...lines, what: 'waking chats failed' }),
    fallback,
  });

  const isAlive = alive ?? appServerWatch(appServerPid, { executable: parentExecutable });
  let reason = null;
  let finished;
  const ended = new Promise((resolve) => {
    finished = resolve;
  });
  const timers = [];
  const stop = (why = 'stopped') => {
    if (reason !== null) return ended.then(() => {});
    reason = why;
    for (const timer of timers) clearInterval(timer);
    (async () => {
      await waker.stop().catch(() => {}); // its round writes under the lease
      // The lease is released at once; a pull still in flight at Google is
      // not waited for beyond a few seconds, as in the tool server.
      await Promise.race([mailroom.stop().catch(() => {}), delay(STOP_WAIT_MS, undefined, { ref: false })]);
      if (why !== 'replaced') {
        quietly(() =>
          inTransaction(store, () => {
            if (own(readMailroomProcess(store))) store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);
          }),
        );
      }
      quietly(() => store.close());
      finished(why);
    })();
    return ended.then(() => {});
  };
  const every = (ms, fn) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    timers.push(timer);
  };
  every(watchEveryMs, () => {
    if (reason === null && !quietly(() => isAlive(appServerPid))) stop('app-server-gone');
  });
  every(renewMs, () => {
    if (reason !== null) return;
    let still;
    try {
      still = inTransaction(store, () => {
        if (!own(readMailroomProcess(store))) return false;
        write(clock());
        return true;
      });
    } catch {
      return; // busy: try again at the next renewal
    }
    if (!still) stop('replaced');
  });

  return { on: true, running: true, reason: undefined, mailroom, ended, stop: () => stop('stopped') };
}

// Starts the background process for the app-server appServerPid and lets it go.
export function spawnMailroomProcess({ appServerPid, env = process.env, execPath = process.execPath, spawn = spawnChild } = {}) {
  try {
    const child = spawn(execPath, [SCRIPT, '--app-server', String(appServerPid)], {
      detached: true,
      stdio: 'ignore',
      env,
      cwd: PLUGIN_DIR,
    });
    child?.on?.('error', () => {});
    child?.unref?.();
    return child ?? null;
  } catch {
    return null;
  }
}

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  // The signals are caught from the first moment: one that comes while the
  // process starts stops it as soon as it runs, with its row and lease cleaned.
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  let handle = null;
  let asked = false;
  const onSignal = () => {
    asked = true;
    handle?.stop();
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    return await run(argv, deps, (started) => {
      handle = started;
      if (asked) started.stop();
    });
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

async function run(argv, deps, started) {
  const env = deps.env ?? process.env;
  const raw = argValue(argv, '--app-server');
  const appServerPid = /^[1-9]\d*$/.test(raw ?? '') ? Number(raw) : null;
  const parent = isPid(appServerPid) ? (deps.parentExecutable ?? executableOf(appServerPid)) : null;
  const on = isPid(appServerPid) && toolServerOn({ env, parentExecutable: parent });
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
  const handle = await startCodexMailroom({
    home: deps.home ?? os.homedir(),
    env,
    appServerPid: appServerPid ?? undefined,
    parentExecutable: parent,
    opener: on ? chatOpener() : null,
    makePubSub,
    tokens,
    certs,
  });
  if (!handle.running) return handle.reason;
  started(handle);
  // Keeps the process up: the mailroom's own timers do not.
  const keepAlive = setInterval(() => {}, 60 * 60 * 1000);
  try {
    return await handle.ended;
  } finally {
    clearInterval(keepAlive);
  }
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`heyfleet codex mailroom: ${startProblem(error, HARNESS)}\n`);
      process.exit(1);
    },
  );
}
