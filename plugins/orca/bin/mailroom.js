// The Orca mailroom (docs/design.md, the Orca row of the wake table).
// The plugin's worker runs on Orca's own Node 24, which the core does not
// support, so it starts this file as a child process on system Node 26, by
// the full path setup recorded (~/.heyfleet/orca/node-path).
//
// It runs core's mailroom for the `orca` identity (receive, directory, cards,
// outbox, under the lease) and the waker (lib/waker.js), which delivers each
// notice for an Orca bot as Orca mail sent from a terminal. Only the
// worker can open and close terminals and change the status bar item (Orca's
// host API), so this process asks it, one JSON object per line on standard
// output, and reads its answers on standard input (see worker.mjs). Nothing
// else goes to standard output; log lines go to standard error. When a pipe to
// the worker closes (it stopped), the mailroom stops, releases the lease and
// the process exits. A delivery that is under way is ended first,
// within its STOP_MS, so the lease is given up well inside the 5 s that main()
// allows.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { heyfleetDir, identityReader } from '../core/identity.js';
import { STORE_FILE, problemLines, readSetup } from '../core/tool-server.js';
import { openStore } from '../core/store.js';
import { startProblem } from '../core/problems.js';
import { startMailroom } from '../core/mailroom.js';
import { topicsReader } from '../core/pubsub.js';
import { readFallback } from '../core/chats.js';
import { botWatch, chatGone, orcaBots } from '../lib/bots.js';
import { deliverMail } from '../lib/deliver.js';
import { startStatus, watchPulls } from '../lib/status.js';
import { startWaker } from '../lib/waker.js';
import { findOrca, orcaRunner } from '../lib/orca-cli.js';

const HARNESS = 'orca';

export async function startOrcaMailroom({
  home = os.homedir(),
  orcaBin,
  orca,
  openTerminal,
  closeTerminal,
  showStatus,
  statusEveryMs = 1000,
  stuckMs,
  pubsub,
  makePubSub,
  tokens,
  certs,
  mailroom: mailroomOptions = {},
  wakeEveryMs = 1000,
  botsEveryMs = 30000,
  goneAfterLists,
  deliverTimeoutMs = 60000,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const dir = heyfleetDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) {
    showStatus?.({ state: 'setup' });
    throw new Error(`not set up: run heyfleet setup --harness ${HARNESS}`);
  }
  // The first identity names the subscriptions (a rotation keeps the id);
  // core reads identity.json again when it changes, so new keys apply
  // without a restart.
  const { config, robot, inboxSubscription, directorySubscription } = ready;
  const readTopics = topicsReader(dir, config);
  const usePubsub =
    pubsub ??
    makePubSub?.({
      project: config.project,
      account: config.account,
      impersonate: robot ?? undefined,
      tokens,
    });
  const identity = identityReader(dir);
  const store = openStore(path.join(dir, STORE_FILE));
  const fallback = () => readFallback(dir);
  const lines = { harness: HARNESS, from: 'heyfleet mailroom', write: (line) => log(line.trimEnd()) };
  let status = null;
  const pulls = watchPulls({ stuckMs });
  const tellProblem = mailroomOptions.onError ?? problemLines(lines);
  const mailroom = startMailroom({
    store,
    identity,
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
    onLogin(problem, line) {
      if (problem) pulls.works();
      log(`heyfleet mailroom: ${line}`);
      status?.look();
    },
    ...mailroomOptions,
    onError(error) {
      pulls.failed();
      tellProblem(error);
    },
    onWorks: pulls.works,
    topics: readTopics,
  });

  if (showStatus) status = startStatus({ store, show: showStatus, everyMs: statusEveryMs, stuck: pulls.stuck });

  // The Orca bots, read again every botsEveryMs; the last good list stays
  // when a read fails. An answer without a list of worktrees is no list.
  let bots = null;
  let readAt = -Infinity;
  const watch = botWatch({ goneAfterLists });
  const getBots = async ({ signal } = {}) => {
    const at = Date.now();
    if (at - readAt >= botsEveryMs) {
      try {
        const ps = await orca(['worktree', 'ps'], { signal });
        if (ps?.ok === true && Array.isArray(ps.result?.worktrees)) {
          watch.saw({ ps, home, at });
          bots = orcaBots({ ps, home });
          readAt = Date.now();
        }
      } catch {
        // keep the last list
      }
    }
    return bots;
  };

  const deliver = (args) =>
    deliverMail({ ...args, orcaBin, dir: path.join(dir, 'mail'), openTerminal, closeTerminal, timeoutMs: deliverTimeoutMs });
  const waker = startWaker({
    store,
    lease: mailroom.lease,
    deliver,
    chatGone: (args) => chatGone({ ...args, orca }),
    getBots,
    everyMs: wakeEveryMs,
    fallback,
    gone: watch.gone,
    // For the notice that a job waits (2026-12-25).
    address: `${config.person}/${config.machine}/${HARNESS}`,
    kick: () => mailroom.kick(),
    log,
    onError: mailroomOptions.onError ?? problemLines({ ...lines, what: 'waking chats failed' }),
  });

  let stopping = null;
  return {
    mailroom,
    stop() {
      stopping ??= (async () => {
        status?.stop();
        await waker.stop(); // its round writes under the lease and in the store
        await mailroom.stop();
        store.close();
      })();
      return stopping;
    },
  };
}

// The worker's side of the line protocol: requests out on stdout, answers in on stdin.
// When the worker or Orca dies, both pipes close and no answer can come any
// more: a close request fails at once, and nothing is written. An open request
// that was sent already stays without an answer, never a failure: its terminal
// may be sending. whenClosed is told first of all, so that the waker is stopped
// before the round goes on to a notice that can no longer be sent.
function workerChannel(input, output) {
  let next = 1;
  const waiting = new Map(); // id -> { op, resolve }
  let closed = false;
  let tellClosed = () => {};
  const noWorker = { ok: false, error: 'the worker is gone' };
  const onClosed = () => {
    if (closed) return;
    closed = true;
    tellClosed();
    for (const [id, { op, resolve }] of waiting) {
      if (op !== 'close') continue;
      waiting.delete(id);
      resolve(noWorker);
    }
  };
  input.once('end', onClosed);
  input.once('close', onClosed);
  output.once('close', onClosed);
  output.on('error', onClosed); // EPIPE: without a listener it would end the process
  readline.createInterface({ input }).on('line', (line) => {
    let answer;
    try {
      answer = JSON.parse(line);
    } catch {
      return;
    }
    const pending = waiting.get(answer?.id);
    if (!pending) return;
    waiting.delete(answer.id);
    pending.resolve(answer);
  });
  const request = (message) =>
    new Promise((resolve) => {
      if (closed) {
        resolve(noWorker);
        return;
      }
      const id = next++;
      waiting.set(id, { op: message.op, resolve });
      output.write(`${JSON.stringify({ id, ...message })}\n`);
    });
  return {
    whenClosed(fn) {
      if (closed) fn();
      else tellClosed = fn;
    },
    async openTerminal({ path: where, title, command }) {
      const answer = await request({ op: 'open', path: where, title, command });
      // ok false: the worker opened nothing. ok true without an id: a
      // terminal may run the send; deliverMail still reads its result.
      if (answer.ok !== true) throw new Error(answer.error ?? 'no terminal');
      return { terminalId: typeof answer.terminalId === 'string' ? answer.terminalId : null };
    },
    async closeTerminal(terminalId) {
      const answer = await request({ op: 'close', terminalId });
      if (answer.ok !== true) throw new Error(answer.error ?? 'not closed');
    },
    // The status bar item; whether it could be shown changes nothing here.
    showStatus(status) {
      request({ op: 'status', ...status });
    },
  };
}

function readLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export async function main(deps = {}) {
  const home = deps.home ?? os.homedir();
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const dir = heyfleetDir(HARNESS, { home });
  // gcloud's folder, as setup recorded it: the worker's PATH may lack it.
  const gcloudDir = readLine(path.join(dir, 'gcloud-dir'));
  if (gcloudDir) process.env.PATH = `${gcloudDir}${path.delimiter}${process.env.PATH ?? ''}`;
  const { createPubSub } = await import('../core/pubsub.js');
  const { createTokenHelper } = await import('../core/gcloud-tokens.js');
  const { googleCerts } = await import('../core/account-proof.js');
  const tokens = deps.tokens ?? createTokenHelper(gcloudDir ? { command: path.join(gcloudDir, 'gcloud') } : {});
  const certs = deps.certs ?? googleCerts();
  const makePubSub = deps.makePubSub ?? createPubSub;
  const orcaBin = deps.orcaBin ?? findOrca({ env: process.env, home });
  const channel = deps.channel ?? workerChannel(input, output);
  const running = await startOrcaMailroom({
    home,
    orcaBin,
    orca: deps.orca ?? orcaRunner({ bin: orcaBin }),
    openTerminal: channel.openTerminal,
    closeTerminal: channel.closeTerminal,
    showStatus: channel.showStatus,
    makePubSub,
    tokens,
    certs,
  });
  const quit = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      input.off('end', finish);
      if (deps.input === undefined) process.off('SIGTERM', finish);
      deps.signal?.removeEventListener('abort', finish);
      resolve();
    };
    input.once('end', finish);
    if (deps.input === undefined) process.once('SIGTERM', finish);
    if (deps.signal) {
      if (deps.signal.aborted) finish();
      else deps.signal.addEventListener('abort', finish, { once: true });
    }
    if (!settled) {
      channel.whenClosed?.(() => {
        running.stop();
        finish();
      });
    }
  });
  await quit;
  // This timer also keeps the process alive while it stops: with standard input
  // ended, nothing else may, and it would exit with the lease still held.
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, 5000);
  });
  await Promise.race([running.stop(), limit]);
  clearTimeout(timer);
}

if (import.meta.main) {
  // A log line that nobody reads any more (the worker died) must not end the
  // process before it has given up the lease.
  process.stderr.on('error', () => {});
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`heyfleet orca mailroom: ${startProblem(error, HARNESS)}\n`);
      process.exit(1);
    },
  );
}
