#!/usr/bin/env node
// The plugin's stdio tool server (.mcp.json). Off outside the desktop app:
// then it lists no tools and opens nothing.
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginOn, runToolServer } from '../lib/plugin.js';
import { startProblem } from '../core/problems.js';

export async function main(deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const options = { env, home, input, output, parentPid: deps.parentPid ?? process.ppid };
  if (pluginOn(env)) {
    const { createPubSub } = await import('../core/pubsub.js');
    const { createTokenHelper } = await import('../core/gcloud-tokens.js');
    const { googleCerts } = await import('../core/account-proof.js');
    options.tokens = deps.tokens ?? createTokenHelper();
    options.certs = deps.certs ?? googleCerts();
    options.makePubSub = deps.makePubSub ?? createPubSub;
  }
  const inputEnded = new Promise((resolve) => input.once('end', resolve));
  const server = await runToolServer(options);
  // A pull still in flight at Google is not waited for beyond a few seconds.
  await Promise.race([server.closed, inputEnded.then(() => delay(5000, undefined, { ref: false }))]);
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`heyfleet tool server: ${startProblem(error, 'claude-code')}\n`);
      process.exit(1);
    },
  );
}
