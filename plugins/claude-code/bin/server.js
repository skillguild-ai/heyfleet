#!/usr/bin/env node
// The plugin's stdio tool server (.mcp.json). Off outside the desktop app:
// then it lists no tools and opens nothing.
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginOn, runToolServer } from '../lib/plugin.js';

async function main() {
  const env = process.env;
  const home = os.homedir();
  const options = { env, home, input: process.stdin, output: process.stdout, parentPid: process.ppid };
  if (pluginOn(env)) {
    const { createPubSub } = await import('../core/pubsub.js');
    const { createTokenHelper } = await import('../core/gcloud-tokens.js');
    const { googleCerts } = await import('../core/account-proof.js');
    const { readSetupConfig } = await import('../lib/config.js');
    const config = readSetupConfig(home);
    const tokens = createTokenHelper();
    options.tokens = tokens;
    options.certs = googleCerts();
    options.pubsub = config
      ? createPubSub({ project: config.project, account: config.account, impersonate: config.robot ?? undefined, tokens })
      : null;
  }
  const inputEnded = new Promise((resolve) => process.stdin.once('end', resolve));
  const server = await runToolServer(options);
  // A pull still in flight at Google is not waited for beyond a few seconds.
  await Promise.race([server.closed, inputEnded.then(() => delay(5000, undefined, { ref: false }))]);
}

main().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`agent-msg tool server: ${error?.message ?? error}\n`);
    process.exit(1);
  },
);
