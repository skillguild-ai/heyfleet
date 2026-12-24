// Copilot's mailroom for the time when no Copilot chat is loaded
// (docs/design.md "Copilot's mailroom in the Orca plugin"). The Orca plugin's worker
// starts this file as a child process, on the Node that Copilot's setup
// recorded, while Copilot is set up.
//
// It is one more tool server of the `copilot` identity, with no chat: the
// lease in Copilot's store decides whether this process or a loaded chat works
// as the mailroom and wakes chats. Before a wake it asks whether the GitHub
// Copilot app itself runs. Standard input carries nothing: when it ends (the
// worker stopped), or on SIGTERM, the lease is given up and the process exits.
// Log lines go to standard error.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_EXECUTABLE, copilotReady } from '../core/copilot-app.js';
import { copilotSend } from '../core/copilot-waker.js';
import { startCopilotServer } from '../core/copilot-server.js';
import { heyfleetDir } from '../core/identity.js';
import { startProblem } from '../core/problems.js';
import { CONFIG_CHANGED } from '../core/pubsub.js';
import { problemLines, readSetupConfig } from '../core/tool-server.js';

const HARNESS = 'copilot';
// A chat that the app unloads can leave its lease behind, which costs 45 s; a
// wake must still come within one minute (core's own default is 15 s).
const ACQUIRE_EVERY_MS = 5000;

function isSetUp(dir) {
  try {
    return readSetupConfig(dir) !== null;
  } catch {
    return true; // the files are there; what is wrong with them is another error
  }
}

export async function startCopilotMailroom({
  home = os.homedir(),
  pubsub,
  makePubSub,
  tokens,
  certs,
  send = copilotSend(APP_EXECUTABLE),
  ready = copilotReady(),
  wakeEveryMs,
  log = (line) => process.stderr.write(`${line}\n`),
  mailroom = {},
} = {}) {
  const dir = heyfleetDir(HARNESS, { home });
  const input = new PassThrough();
  // The end of the input stops everything, but only a moment later: no wake
  // may start in that moment.
  let ending = false;
  const end = () => {
    ending = true;
    input.end();
  };
  // Other settings, or none: end. The worker starts this again with the new
  // ones, or not at all.
  const endOr = (tell) => (error) => {
    if (error?.code === CONFIG_CHANGED || !isSetUp(dir)) end();
    else tell(error);
  };
  const lines = { harness: HARNESS, from: 'heyfleet Copilot mailroom', write: (line) => log(line.trimEnd()) };
  const server = await startCopilotServer({
    home,
    input,
    output: new PassThrough().resume(), // no client, so nothing is answered
    pubsub,
    makePubSub,
    tokens,
    certs,
    send,
    ready: async () => (await ready()) && !ending,
    wakeEveryMs,
    log,
    mailroom: {
      acquireEveryMs: ACQUIRE_EVERY_MS,
      onLogin: (_problem, line) => log(`heyfleet Copilot mailroom: ${line}`),
      ...mailroom,
      onError: endOr(problemLines(lines)),
    },
    onWakeError: endOr(problemLines({ ...lines, what: 'waking chats failed' })),
  });
  if (!server.mailroom) end();
  return {
    mailroom: server.mailroom,
    closed: server.closed,
    stop() {
      end();
      return server.closed;
    },
  };
}

export async function main() {
  const home = os.homedir();
  // gcloud's folder, as setup recorded it: the worker's PATH may lack it.
  try {
    const gcloudDir = fs.readFileSync(path.join(heyfleetDir(HARNESS, { home }), 'gcloud-dir'), 'utf8').trim();
    if (gcloudDir) process.env.PATH = `${gcloudDir}${path.delimiter}${process.env.PATH ?? ''}`;
  } catch {
    // not recorded: PATH as it is
  }
  const { createPubSub } = await import('../core/pubsub.js');
  const { createTokenHelper } = await import('../core/gcloud-tokens.js');
  const { googleCerts } = await import('../core/account-proof.js');
  const told = new Promise((resolve) => {
    process.once('SIGTERM', resolve);
    process.stdin.once('close', resolve).once('end', resolve).resume();
  });
  const running = await startCopilotMailroom({ home, makePubSub: createPubSub, tokens: createTokenHelper(), certs: googleCerts() });
  await Promise.race([told, running.closed]);
  // The lease is given up at once; a pull still in flight at Google is not
  // waited for beyond a few seconds.
  await Promise.race([running.stop(), delay(4000)]);
}

if (import.meta.main) {
  process.stderr.on('error', () => {}); // the worker died: still give up the lease
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`heyfleet Copilot mailroom: ${startProblem(error, HARNESS)}\n`);
      process.exit(1);
    },
  );
}
