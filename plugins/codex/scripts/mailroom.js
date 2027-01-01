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
//   token over on the Node IPC channel of the start, as its answer to the
//   process's { ask: 'token' }, and then closes the channel (since
//   2026-12-28; it was in the environment), only while its claim still holds.
//   The process asks only when its parent's parent is <pid> (a tool server of
//   that app-server, checked with ps). With no such answer, as when it is run
//   by hand or by another launcher, it reads and opens nothing; without that
//   token in a current row, it starts no mailroom.
// - Before it opens anything of Heyfleet, it checks that message, the gate (no
//   Orca variable) and that <pid> is the app's own bundled `codex app-server`:
//   the bundled codex (waker.js isBundledCodex), with the word app-server in
//   its arguments, and a start time that ps can say. Not set up, or no store
//   yet (a tool server's claim makes one): it ends.
// - It renews the row every PROCESS_RENEW_MS while it still holds its token;
//   one that finds another token stops. At its start and at each renewal it
//   also deletes the lines owed to the app's log that are 7 days old
//   (untold.js expireUntold), and writes those that a busy store kept it from
//   writing, with their own time.
// - The mailroom and the waker are those of the tool server: core's
//   startMailroom under the lease, and startWaker of waker.js with the app's
//   own codex. The tool servers stay standbys under the same lease.
// - It ends when <pid> is gone (a look every 2 s with signal 0, and every 30 s
//   the executable, the arguments and the start time from ps, which must be
//   those of the start, so a reused pid does not keep it running; a look that
//   ps cannot answer ends nothing and is tried again at the next closer look,
//   since 2026-12-29), and on SIGTERM, SIGINT or SIGHUP: the waker stops first (a
//   `codex queue` in flight is killed, an uncertain outcome), then the
//   mailroom, which releases the lease; then the row is deleted, if it is
//   still its own, and the store is closed.
// - The lines it owes the app's log for a wake or an opening that did not
//   work wait in the store (untold.js) until a tool server writes them, or
//   until they are 7 days old.
// It listens on no network port, and writes nothing to stdout.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { underOrca, parentExecutable as executableOf } from './gate.js';
import { startWaker, codexQueue, codexDequeue, isBundledCodex } from './waker.js';
import { chatOpener } from './opener.js';
import { fallbackOf } from './config.js';
import { heyfleetDir, identityReader } from '../core/identity.js';
import { STORE_FILE, problemLines, readSetup } from '../core/tool-server.js';
import { openStore, inTransaction } from '../core/store.js';
import { startMailroom } from '../core/mailroom.js';
import { topicsReader } from '../core/pubsub.js';
import { startProblem } from '../core/problems.js';
import { recordUntold, expireUntold, UNTOLD_MAX_AGE_MS } from './untold.js';

const HARNESS = 'codex';
export const PROCESS_KEY = 'codex-mailroom-process';
export const PROCESS_RENEW_MS = 15_000;
export const PROCESS_STALE_MS = 45_000;
// Where 0.6.0 handed the token over; taken out of any environment, so that a
// stale one reaches no process.
const OLD_TOKEN_ENV = 'HEYFLEET_CODEX_MAILROOM_TOKEN';
const HANDSHAKE_WAIT_MS = 10_000;
const WATCH_EVERY_MS = 2000;
const LOOK_CLOSER_MS = 30_000;
const STOP_WAIT_MS = 5000;
const SCRIPT = fileURLToPath(import.meta.url);
const PLUGIN_DIR = path.dirname(path.dirname(SCRIPT));
// The plugin's own tool server, the only launcher of this process.
const SERVER_SCRIPT = path.join(path.dirname(SCRIPT), 'server.js');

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

// The claim of token stands: one read of the row, which holds token and is
// current at now (the tool server's answer to the process's ask).
export function claimHolds(store, token, { now = Date.now(), staleMs = PROCESS_STALE_MS } = {}) {
  if (typeof token !== 'string' || token === '') return false;
  const row = readMailroomProcess(store);
  return row !== null && row.token === token && current(row, now, staleMs);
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
  dequeue,
  opener = null,
  wakeEveryMs = 1000,
  log = (line) => process.stderr.write(`${line}\n`),
  mailroom: mailroomOptions = {},
  // Runs fn every ms and gives a function that cancels it; a test seam.
  every: schedule = repeat,
  // The look of the app-server that the launch checks made before the ask
  // (main). It stays the identity that every later look must match.
  seen: given = null,
} = {}) {
  const idle = (reason) => ({ on: reason !== 'off', running: false, reason, mailroom: null, ended: Promise.resolve(reason), stop: async () => {} });
  if (underOrca(env) || !isPid(appServerPid) || typeof token !== 'string' || token === '') return idle('off');
  const seen = given ?? quietly(() => lookUp(appServerPid)) ?? null;
  if (!isAppServer(seen)) return idle('off');
  if (given) {
    // The look before the ask can be as old as the wait for the token: the
    // same app-server must still run right before anything of Heyfleet is
    // read. main reports these two reasons to the tool server (2026-12-28).
    if (quietly(() => alive(appServerPid)) !== true) return idle('app-server-gone');
    const again = quietly(() => lookUp(appServerPid)) ?? null;
    if (again === null) return idle('lookup-failed');
    if (!sameProcess(seen, again)) return idle('app-server-gone');
  }
  const parentExecutable = seen.executable;
  const dir = heyfleetDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) return idle('not-set-up');
  // The tool server's claim is in the store, so a missing store means no
  // claim: none is made here.
  const file = path.join(dir, STORE_FILE);
  if (!fs.existsSync(file)) return idle('not-asked');

  const store = openStore(file, { create: false });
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
  // The lines owed to the app's log that no tool server wrote go after 7 days
  // also while only this process runs: now, and at each renewal.
  const expire = () => quietly(() => expireUntold(store, { now: clock() }));
  expire();

  const { config, robot, inboxSubscription, directorySubscription } = ready;
  const usePubsub =
    pubsub ??
    makePubSub?.({ project: config.project, account: config.account, impersonate: robot ?? undefined, tokens });
  const lines = { harness: HARNESS, from: 'heyfleet codex mailroom', write: (line) => log(line.trimEnd()) };
  const fallback = () => fallbackOf(home);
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
    onState: onMailroomState,
    onError: mailroomOptions.onError ?? problemLines(lines),
    topics: topicsReader(dir, config),
  });
  // A line about a wake or an opening waits in the store until a tool server
  // writes it to the app's log (untold.js): this process's own output goes
  // nowhere. One that a busy store did not take waits here, with its own
  // time, and is written at the next renewal or the next line, in order.
  const owed = [];
  const writeOwed = () => {
    while (owed.length > 0) {
      if (Math.abs(clock() - owed[0].now) >= UNTOLD_MAX_AGE_MS) {
        owed.shift(); // as expireUntold would delete it
        continue;
      }
      try {
        recordUntold(store, owed[0]);
      } catch {
        return; // busy or closed: tried again later
      }
      owed.shift();
    }
  };
  const wakeLog = (line, detail) => {
    if (detail) {
      owed.push({ ...detail, now: clock() });
      writeOwed();
    }
    log(line);
  };
  const waker = startWaker({
    store,
    lease: mailroom.lease,
    queue: queue ?? codexQueue(parentExecutable),
    dequeue: dequeue ?? codexDequeue(parentExecutable, { env, home }),
    opener,
    everyMs: wakeEveryMs,
    log: wakeLog,
    onError: mailroomOptions.onError ?? problemLines({ ...lines, what: 'waking chats failed' }),
    fallback,
    leaseSignal: () => activeLeaseAbort?.signal ?? null,
  });

  // Real elapsed time, as core's intervals: `clock` is for the row's times.
  let lookedAt = performance.now();
  // Every watchEveryMs whether it runs; every lookCloserMs also that it is
  // still the one seen at the start. A look that ps cannot answer ends
  // nothing: signal 0 still says the app-server runs, and the next closer
  // look tries again. Until 2026-12-29 three such looks in a row ended the
  // process, and with no chat loaded nothing started it again for hours.
  const stillThere = () => {
    if (!alive(appServerPid)) return false;
    if (performance.now() - lookedAt < lookCloserMs) return true;
    lookedAt = performance.now();
    const look = quietly(() => lookUp(appServerPid)) ?? null;
    return look === null || sameProcess(seen, look);
  };
  let reason = null;
  let finished;
  const ended = new Promise((resolve) => {
    finished = resolve;
  });
  const cancels = [];
  const stop = (why = 'stopped') => {
    if (reason !== null) return ended.then(() => {});
    reason = why;
    for (const cancel of cancels) quietly(cancel);
    (async () => {
      await waker.stop().catch(() => {}); // its round writes under the lease
      // The lease is released at once; a pull still in flight at Google is
      // not waited for beyond a few seconds, as in the tool server.
      await Promise.race([mailroom.stop().catch(() => {}), delay(STOP_WAIT_MS, undefined, { ref: false })]);
      writeOwed(); // a last try before the store closes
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
    cancels.push(schedule(ms, fn));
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
    if (!still) {
      stop('replaced');
      return;
    }
    expire(); // also after a resume, when the clock jumped
    writeOwed();
  });

  return { on: true, running: true, reason: undefined, mailroom, ended, stop: () => stop('stopped') };
}

// The parent pid of pid, from ps, or null.
export function parentPidOf(pid) {
  if (!isPid(pid)) return null;
  const text = psField(pid, 'ppid');
  return text !== null && /^\d+$/.test(text) ? Number(text) : null;
}

const realPath = (file) => quietly(() => fs.realpathSync(file)) ?? null;

// The working folder of pid on macOS, from lsof, or null.
function cwdOf(pid) {
  return quietly(() => {
    const result = spawnSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 5000 });
    if (result.error || typeof result.stdout !== 'string') return null;
    const line = result.stdout.split('\n').find((l) => l.startsWith('n/'));
    return line ? line.slice(1) : null;
  }) ?? null;
}

// What the process looks at of its launcher pid: its parent pid, the real
// path of its executable, and the real path of its script (its first argument
// after the executable, against its working folder); null when one cannot be
// read. /proc where there is one, else ps and lsof (macOS). A test may give
// `ps(pid, field)`, which answers as `ps -ww -o <field> -p <pid>` without the
// last newline, and `cwdOf`; then the ps branch is used on every system.
export function launcherOf(pid, { ps = null, cwdOf: cwdLook = cwdOf } = {}) {
  if (!isPid(pid)) return null;
  let parentPid = null;
  let executable = null;
  let script = null;
  let cwd = null;
  if (!ps && quietly(() => fs.existsSync(`/proc/${pid}/stat`))) {
    const stat = quietly(() => fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) ?? '';
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    parentPid = /^\d+$/.test(after[1] ?? '') ? Number(after[1]) : null;
    executable = quietly(() => fs.readlinkSync(`/proc/${pid}/exe`)) ?? null;
    const argv = (quietly(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')) ?? '').split('\0');
    script = argv[1] || null;
    cwd = quietly(() => fs.readlinkSync(`/proc/${pid}/cwd`)) ?? null;
  } else {
    const given = (field) => {
      const text = quietly(() => ps(pid, field));
      return typeof text === 'string' && text !== '' ? text : null;
    };
    if (ps) {
      const text = given('ppid=')?.trim() ?? '';
      parentPid = /^\d+$/.test(text) ? Number(text) : null;
      executable = given('comm=');
    } else {
      parentPid = parentPidOf(pid);
      executable = executableOf(pid);
    }
    const args = ps
      ? given('args=')
      : (quietly(() => {
          const result = spawnSync('/bin/ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
          return result.status === 0 && !result.error ? result.stdout.replace(/\r?\n$/, '') : null;
        }) ?? null);
    // ps gives the arguments as one string, so no word boundary is assumed:
    // the string must start with exactly the exec path and one space, and the
    // whole rest, spaces included, is the script. Anything else (another
    // argv[0], no rest) gives no script (2026-12-28).
    const lead = executable ? `${executable} ` : null;
    if (args === null) return null; // ps could not answer
    script = lead && args.startsWith(lead) && args.length > lead.length ? args.slice(lead.length) : null;
    cwd = quietly(() => cwdLook(pid)) ?? null;
  }
  // A launcher that was read but names no script (none, or one that is not
  // exactly the rest) is not this plugin's: script null, refused as such.
  if (!isPid(parentPid) || !executable || !cwd) return null;
  // An exec path that names no file (an argv[0] that is not a path) leaves the
  // launcher unread: null. A script that names no file (extra arguments, or no
  // script at all) is a launcher that is not this plugin's: script null.
  const realExecutable = realPath(executable);
  if (!realExecutable) return null;
  return { parentPid, executable: realExecutable, script: script ? realPath(path.resolve(cwd, script)) : null };
}

// The launcher is this plugin's own tool server under appServerPid: the same
// Node as this process, and scripts/server.js beside this file.
function isOwnToolServer(launcher, appServerPid) {
  const executable = realPath(process.execPath);
  const server = realPath(SERVER_SCRIPT);
  return (
    launcher.parentPid === appServerPid &&
    executable !== null &&
    launcher.executable === executable &&
    server !== null &&
    launcher.script === server
  );
}

function repeat(ms, fn) {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Starts the background process for the app-server appServerPid and lets it go.
// The token goes on the IPC channel of the start, as the answer to the
// child's first message { ask: 'token' }: no other process sees it, and a
// process that was not started so gets none (2026-12-28). It is sent only when
// asked, because a message that comes while the child still loads, before it
// listens, is lost. The channel stays open after it, so that the child can
// still say { refused } when its check right before setup fails; the child
// closes it then, or once it runs. Only one token is sent. A start that fails
// later shows as the child's 'error' or 'close' (server.js gives the row back
// then).
export function spawnMailroomProcess({
  appServerPid,
  token,
  env = process.env,
  execPath = process.execPath,
  spawn = spawnChild,
  // Called at the child's ask: the token goes only while it says true (the
  // tool server's claim is still current and its own).
  confirm = () => true,
  // Called with the reason when the child says it does not start.
  onRefused = null,
} = {}) {
  try {
    const childEnv = { ...env };
    delete childEnv[OLD_TOKEN_ENV];
    const child = spawn(execPath, [SCRIPT, '--app-server', String(appServerPid)], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: childEnv,
      cwd: PLUGIN_DIR,
    });
    if (!child) return null;
    child.on?.('error', () => {});
    const close = () => quietly(() => child.disconnect?.());
    // Only the child's first message may be the ask; anything else after it,
    // but a refusal, closes the channel and gets nothing.
    let first = true;
    child.on?.('message', (message) => {
      if (typeof message?.refused === 'string') {
        quietly(() => onRefused?.(message.refused));
        close();
        return;
      }
      const wasFirst = first;
      first = false;
      if (!wasFirst || message?.ask !== 'token' || quietly(confirm) !== true) {
        close();
        return;
      }
      try {
        child.send({ token }, (error) => {
          if (error) close();
        });
      } catch {
        close();
      }
    });
    // The channel keeps this tool server up no longer than its own input.
    quietly(() => child.channel?.unref?.());
    child.unref?.();
    return child;
  } catch {
    return null;
  }
}

// The token of the start: asked for with { ask: 'token' } on the IPC channel
// from the tool server that started this process, once this process listens;
// the tool server's first answer, or null (no channel, as when run by hand;
// the channel closed; another answer; none within HANDSHAKE_WAIT_MS). The
// channel is closed after it, except after a token with keepOpen, when the
// caller closes it once it has nothing more to say.
export function receiveToken({ proc = process, waitMs = HANDSHAKE_WAIT_MS, keepOpen = false } = {}) {
  if (!proc.channel || typeof proc.send !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const done = (token) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off('message', onMessage);
      proc.off('disconnect', onDisconnect);
      if (token === null || !keepOpen) quietly(() => proc.disconnect?.());
      resolve(token);
    };
    const onMessage = (message) => {
      const token = message?.token;
      done(typeof token === 'string' && token !== '' ? token : null);
    };
    const onDisconnect = () => done(null);
    proc.on('message', onMessage);
    proc.on('disconnect', onDisconnect);
    timer = setTimeout(() => done(null), waitMs);
    try {
      proc.send({ ask: 'token' }, (error) => {
        if (error) done(null);
      });
    } catch {
      done(null);
    }
  });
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
  // A token in the environment counts for nothing, and is taken out at once,
  // so that no child (codex queue) gets it.
  delete env[OLD_TOKEN_ENV];
  const raw = argValue(argv, '--app-server');
  const appServerPid = /^[1-9]\d*$/.test(raw ?? '') ? Number(raw) : null;
  const ownChannel = !deps.report && !deps.receiveToken;
  const closeChannel = () => {
    if (ownChannel) quietly(() => process.channel && process.disconnect());
  };
  if (underOrca(env) || !isPid(appServerPid)) {
    closeChannel();
    return 'off';
  }
  // A launch that does not start says why on its channel, so that the tool
  // server that started it writes one line to the app's log (2026-12-28).
  const report =
    deps.report ??
    ((message) =>
      new Promise((resolve) => {
        if (!process.channel) return resolve();
        try {
          process.send(message, () => resolve());
        } catch {
          resolve();
        }
      }));
  const refuse = async (reason) => {
    await Promise.resolve(quietly(() => report({ refused: reason }))).catch(() => {});
    closeChannel();
    return 'off';
  };
  // Started by this plugin's own tool server, under that app-server, which is
  // the app's bundled codex app-server: checked with ps and lsof alone, before
  // the token is asked for and before anything of Heyfleet is read. Another
  // launcher gets no question (2026-12-28).
  const ppid = deps.ppid ?? process.ppid;
  const launcher = isPid(ppid) ? (quietly(() => (deps.launcherOf ?? launcherOf)(ppid)) ?? null) : null;
  if (launcher === null) return refuse('lookup-failed');
  if (!isOwnToolServer(launcher, appServerPid)) return refuse('launcher');
  const look = quietly(() => (deps.lookUp ?? lookUpProcess)(appServerPid)) ?? null;
  if (look === null) return refuse('lookup-failed');
  if (!isAppServer(look)) return refuse('app-server');
  // Nothing is read or opened before the tool server's answer is here. The
  // channel stays open until the check right before setup is done.
  const token = await (deps.receiveToken ?? receiveToken)({ keepOpen: true });
  if (typeof token !== 'string' || token === '') {
    closeChannel();
    return 'off';
  }
  const on = true;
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
  const passed = {};
  for (const key of ['lookUp', 'alive', 'clock', 'every', 'renewMs', 'watchEveryMs', 'lookCloserMs', 'staleMs', 'pubsub', 'queue', 'dequeue', 'log']) {
    if (deps[key] !== undefined) passed[key] = deps[key];
  }
  const handle = await startCodexMailroom({
    home: deps.home ?? os.homedir(),
    env,
    appServerPid,
    token,
    opener: deps.opener !== undefined ? deps.opener : on ? chatOpener() : null,
    seen: look,
    makePubSub,
    tokens,
    certs,
    ...passed,
  });
  if (!handle.running) {
    if (handle.reason === 'app-server-gone' || handle.reason === 'lookup-failed') return refuse(handle.reason);
    closeChannel();
    return handle.reason;
  }
  closeChannel();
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
