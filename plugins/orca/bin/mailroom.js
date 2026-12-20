// The Orca mailroom (issue 17.1; design.md, the Orca row of the wake table).
// The plugin's worker runs on Orca's own Node 24, which the core does not
// support, so it starts this file as a child process on system Node 26, by
// the full path setup recorded (~/.agent-msg/orca/node-path).
//
// It runs core's mailroom for the `orca` identity (receive, directory, cards,
// outbox, under the lease) and the waker (lib/waker.js), which delivers each
// wake-on notice for an Orca bot as Orca mail sent from a terminal. Only the
// worker can open and close terminals (Orca's host API), so this process asks
// it, one JSON object per line on standard output, and reads its answers on
// standard input (see worker.mjs). Nothing else goes to standard output; log
// lines go to standard error. When standard input ends (the worker stopped),
// the mailroom stops, releases the lease and the process exits.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { agentMsgDir, loadOrCreateIdentity, identityReader, IDENTITY_FILE } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { idText } from '../core/friends.js';
import { startMailroom } from '../core/mailroom.js';
import { readFallback } from '../core/chats.js';
import { orcaBots } from '../lib/bots.js';
import { deliverMail } from '../lib/deliver.js';
import { startWaker } from '../lib/waker.js';
import { findOrca, orcaRunner } from '../lib/orca-cli.js';

const HARNESS = 'orca';

function readSetup(dir) {
  if (!fs.existsSync(path.join(dir, IDENTITY_FILE)) || !fs.existsSync(path.join(dir, 'config.json'))) return null;
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  return { config, identity: loadOrCreateIdentity(dir) };
}

export async function startOrcaMailroom({
  home = os.homedir(),
  orcaBin,
  orca,
  openTerminal,
  closeTerminal,
  pubsub,
  tokens,
  certs,
  mailroom: mailroomOptions = {},
  wakeEveryMs = 1000,
  botsEveryMs = 30000,
  deliverTimeoutMs = 60000,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const dir = agentMsgDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) throw new Error(`not set up: run agent-msg setup --harness ${HARNESS}`);
  // The first identity names the subscriptions (a rotation keeps the id);
  // core reads identity.json again when it changes, so new keys apply
  // without a restart.
  const { config, identity: initial } = ready;
  const identity = identityReader(dir);
  const store = openStore(path.join(dir, 'store.db'));
  const fallback = () => readFallback(dir);
  const mailroom = startMailroom({
    store,
    identity,
    project: config.project,
    address: `${config.person}/${config.machine}/${HARNESS}`,
    account: config.account,
    robot: config.robot ?? null,
    pubsub,
    tokens,
    inboxSubscription: `inbox-${idText(initial.id)}`,
    directorySubscription: `dir-${idText(initial.id)}`,
    certs,
    fallback,
    onError: (error) => log(`agent-msg mailroom: ${error?.message ?? error}`),
    ...mailroomOptions,
  });

  // The Orca bots, read again every botsEveryMs; the last good list stays
  // when a read fails.
  let bots = null;
  let readAt = -Infinity;
  const getBots = async () => {
    if (Date.now() - readAt >= botsEveryMs) {
      try {
        const ps = await orca(['worktree', 'ps']);
        if (ps?.ok === true) {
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
  const waker = startWaker({ store, lease: mailroom.lease, deliver, getBots, everyMs: wakeEveryMs, fallback, log });

  let stopping = null;
  return {
    mailroom,
    stop() {
      stopping ??= (async () => {
        waker.stop();
        await mailroom.stop();
        store.close();
      })();
      return stopping;
    },
  };
}

// The worker's side of the line protocol: requests out on stdout, answers in on stdin.
function workerChannel(input, output) {
  let next = 1;
  const waiting = new Map();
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
    pending(answer);
  });
  const request = (message) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      output.write(`${JSON.stringify({ id, ...message })}\n`);
    });
  return {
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
  };
}

function readLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

async function main() {
  const home = os.homedir();
  const dir = agentMsgDir(HARNESS, { home });
  // gcloud's folder, as setup recorded it: the worker's PATH may lack it.
  const gcloudDir = readLine(path.join(dir, 'gcloud-dir'));
  if (gcloudDir) process.env.PATH = `${gcloudDir}${path.delimiter}${process.env.PATH ?? ''}`;
  const ready = readSetup(dir);
  if (!ready) throw new Error(`not set up: run agent-msg setup --harness ${HARNESS}`);
  const { createPubSub } = await import('../core/pubsub.js');
  const { createTokenHelper } = await import('../core/gcloud-tokens.js');
  const { googleCerts } = await import('../core/account-proof.js');
  const tokens = createTokenHelper(gcloudDir ? { command: path.join(gcloudDir, 'gcloud') } : {});
  const pubsub = createPubSub({ project: ready.config.project, account: ready.config.account, impersonate: ready.config.robot ?? undefined, tokens });
  const orcaBin = findOrca({ env: process.env, home });
  const channel = workerChannel(process.stdin, process.stdout);
  const quit = new Promise((resolve) => {
    process.stdin.once('end', resolve);
    process.once('SIGTERM', resolve);
  });
  const running = await startOrcaMailroom({
    home,
    orcaBin,
    orca: orcaRunner({ bin: orcaBin }),
    openTerminal: channel.openTerminal,
    closeTerminal: channel.closeTerminal,
    pubsub,
    tokens,
    certs: googleCerts(),
  });
  await quit;
  await Promise.race([running.stop(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`agent-msg orca mailroom: ${error?.message ?? error}\n`);
      process.exit(1);
    },
  );
}
