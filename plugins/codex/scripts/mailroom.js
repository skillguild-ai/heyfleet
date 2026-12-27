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
// - One process per identity, asked for by a tool server: the tool server
//   claims the state row PROCESS_KEY ({ token, at } and nothing else) in one
//   transaction when it is missing or PROCESS_STALE_MS old, and hands the
//   token over in the environment (TOKEN_ENV). Without that token in a current
//   row, the process does nothing: run by hand it starts no mailroom.
// - Before it opens anything of Heyfleet, it checks the gate (no Orca
//   variable) and that <pid> is the app's own bundled `codex app-server`: the
//   bundled codex (waker.js isBundledCodex), with the word app-server in its
//   arguments, and a start time that ps can say. Not set up: it ends.
// - It renews the row every PROCESS_RENEW_MS while it still holds its token;
//   one that finds another token stops.
// - The mailroom and the waker are those of the tool server: core's
//   startMailroom under the lease, and startWaker of waker.js with the app's
//   own codex. The tool servers stay standbys under the same lease.
// - It ends when <pid> is gone (a look every 2 s with signal 0, and every 30 s
//   the executable, the arguments and the start time from ps, which must be
//   those of the start, so a reused pid does not keep it running; three looks
//   in a row that ps cannot answer end it too), and on SIGTERM, SIGINT or SIGHUP: the waker stops first (a
//   `codex queue` in flight is killed, an uncertain outcome), then the
//   mailroom, which releases the lease; then the row is deleted, if it is
//   still its own, and the store is closed.
// - The lines it owes the app's log for a wake or an opening that did not
//   work wait in the store (untold.js) until a tool server writes them.
// It listens on no network port, and writes nothing to stdout.

import os from 'node:os';
import path from 'node:path';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { underOrca, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue, isBundledCodex } from './waker.js';
import { chatOpener } from './opener.js';
import { fallbackOf } from './config.js';
import { heyfleetDir, identityReader } from '../core/identity.js';
import { STORE_FILE, problemLines, readSetup } from '../core/tool-server.js';
import { openStore, inTransaction } from '../core/store.js';
import { startMailroom } from '../core/mailroom.js';
import { topicsReader } from '../core/pubsub.js';
import { startProblem } from '../core/problems.js';
import { recordUntold } from './untold.js';

const HARNESS = 'codex';
export const PROCESS_KEY = 'codex-mailroom-process';
export const PROCESS_RENEW_MS = 15_000;
export const PROCESS_STALE_MS = 45_000;
export const TOKEN_ENV = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const WATCH_EVERY_MS = 2000;
const LOOKS_MISSED = 3; // looks in a row that ps cannot answer, before it ends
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
    return row && typeof row.token === 'string' && Number.isFinite(row.at) ? { token: row.token, at: row.at } : null;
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

const writeRow = (store, token, at) => store.setState(PROCESS_KEY, JSON.stringify({ token, at }));
const deleteRow = (store) => store.db.prepare('DELETE FROM state WHERE key = ?').run(PROCESS_KEY);

// The tool server's claim: a new token when no current row exists, else null.
export function claimMailroomProcess(store, { now = Date.now(), staleMs = PROCESS_STALE_MS } = {}) {
  return inTransaction(store, () => {
    if (current(readMailroomProcess(store), now, staleMs)) return null;
    const token = randomBytes(16).toString('hex');
    writeRow(store, token, now);
    return token;
  });
}

// Deletes the row when it still holds token.
export function releaseMailroomProcess(store, token) {
  if (typeof token !== 'string' || token === '') return false;
  return inTransaction(store, () => {
    if (readMailroomProcess(store)?.token !== token) return false;
    deleteRow(store);
    return true;
  });
}

function quietly(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// One field of process pid as ps gives it, or null.
function psField(pid, field) {
  return quietly(() => {
    const result = spawnSync('/bin/ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const text = result.status === 0 && !result.error ? result.stdout.trim() : '';
    return text === '' ? null : text;
  }) ?? null;
}

// What the process looks at of its app-server: its executable, its arguments
// (split on white space) and its start time; null when one cannot be read.
export function lookUpProcess(pid) {
  if (!isPid(pid)) return null;
  const executable = executableOf(pid);
  const args = psField(pid, 'args');
  const startedAt = psField(pid, 'lstart');
  if (!executable || !args || !startedAt) return null;
  return { executable, args: args.split(/\s+/), startedAt };
}

// The app's own bundled codex, run as its app-server.
export function isAppServer(look) {
  return (
    look !== null &&
    typeof look === 'object' &&
    isBundledCodex(look.executable) &&
    Array.isArray(look.args) &&
    look.args.includes('app-server') &&
    typeof look.startedAt === 'string' &&
    look.startedAt !== ''
  );
}

const sameProcess = (a, b) => isAppServer(b) && a.executable === b.executable && a.startedAt === b.startedAt;

const signalZero = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: gone; EPERM: another user's process now has the pid
  }
};

export async function startCodexMailroom({
  home = os.homedir(),
  env = process.env,
  appServerPid,
  token,
  lookUp = lookUpProcess,
  alive = signalZero,
  watchEveryMs = WATCH_EVERY_MS,
  lookCloserMs = LOOK_CLOSER_MS,
  renewMs = PROCESS_RENEW_MS,
  staleMs = PROCESS_STALE_MS,
  clock = Date.now,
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
  if (underOrca(env) || !isPid(appServerPid) || typeof token !== 'string' || token === '') return idle('off');
  const seen = quietly(() => lookUp(appServerPid)) ?? null;
  if (!isAppServer(seen)) return idle('off');
  const parentExecutable = seen.executable;
  const dir = heyfleetDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) return idle('not-set-up');

  const store = openStore(path.join(dir, STORE_FILE));
  const own = (row) => row?.token === token;
  const write = (at) => writeRow(store, token, at);
  let claimed;
  try {
    // Only the row that a tool server claimed for this token: run by hand, or
    // after another took the row, it starts nothing and writes nothing.
    claimed = inTransaction(store, () => {
      const now = clock();
      const row = readMailroomProcess(store);
      if (!current(row, now, staleMs)) return 'not-asked';
      if (!own(row)) return 'already-running';
      write(now);
      return 'claimed';
    });
  } catch (error) {
    store.close();
    throw error;
  }
  if (claimed !== 'claimed') {
    store.close();
    return idle(claimed);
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
  // A line about a wake or an opening waits in the store until a tool server
  // writes it to the app's log (untold.js): this process's own output goes
  // nowhere.
  const wakeLog = (line, detail) => {
    if (detail) {
      try {
        recordUntold(store, { ...detail, now: clock() });
      } catch {
        // busy or closed: the line is lost, as it was before
      }
    }
    log(line);
  };
  const waker = startWaker({
    store,
    lease: mailroom.lease,
    queue: queue ?? codexQueue(parentExecutable),
    opener,
    everyMs: wakeEveryMs,
    holdMs,
    log: wakeLog,
    onError: mailroomOptions.onError ?? problemLines({ ...lines, what: 'waking chats failed' }),
    fallback,
  });

  // Real elapsed time, as core's intervals: `clock` is for the row's times.
  let lookedAt = performance.now();
  let missed = 0;
  // Every watchEveryMs whether it runs; every lookCloserMs also that it is
  // still the one seen at the start (a failed look is tried at the next watch).
  const stillThere = () => {
    if (!alive(appServerPid)) return false;
    if (missed === 0 && performance.now() - lookedAt < lookCloserMs) return true;
    const look = quietly(() => lookUp(appServerPid)) ?? null;
    if (look === null) {
      missed += 1;
      return missed < LOOKS_MISSED;
    }
    missed = 0;
    lookedAt = performance.now();
    return sameProcess(seen, look);
  };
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
            if (own(readMailroomProcess(store))) deleteRow(store);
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
    if (reason === null && !quietly(stillThere)) stop('app-server-gone');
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
// The token goes in the environment, which other users' ps does not show.
export function spawnMailroomProcess({ appServerPid, token, env = process.env, execPath = process.execPath, spawn = spawnChild } = {}) {
  try {
    const child = spawn(execPath, [SCRIPT, '--app-server', String(appServerPid)], {
      detached: true,
      stdio: 'ignore',
      env: { ...env, [TOKEN_ENV]: token },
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
  // Taken out at once, so that no child (codex queue) gets it.
  const token = env[TOKEN_ENV];
  delete env[TOKEN_ENV];
  const raw = argValue(argv, '--app-server');
  const appServerPid = /^[1-9]\d*$/.test(raw ?? '') ? Number(raw) : null;
  const on = !underOrca(env) && typeof token === 'string' && token !== '' && isPid(appServerPid);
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
    token,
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
