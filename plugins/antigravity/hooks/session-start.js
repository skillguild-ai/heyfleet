// Antigravity SessionStart hook (issue 31; design.md "Each plugin":
// Antigravity). Records the seen chat in store.db's state table (never
// touches `chats`, which is set only by whoami) and always prints {}.
// Off outside the Antigravity desktop app or under ORCA_*: opens nothing,
// creates nothing, prints {}.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from '../scripts/gate.js';
import { antigravityDir } from '../scripts/config.js';
import { openStore } from '../core/store.js';

const storeFile = (home) => path.join(antigravityDir(home), 'store.db');

export function sessionStartFor({ input, env, home, now } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '{}';
  if (!hookOn({ env, transcriptPath: input.transcriptPath })) return '{}';
  const chat = input.conversationId;
  if (typeof chat !== 'string' || chat === '') return '{}';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '{}';
  const store = openStore(file);
  try {
    store.setState(
      `antigravity-chat:${chat}`,
      JSON.stringify({ conversationId: chat, transcriptPath: input.transcriptPath, seenAt: now ?? Date.now() }),
    );
  } finally {
    store.close();
  }
  return '{}';
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }
  const out = sessionStartFor({ input, env: process.env, home: os.homedir() });
  process.stdout.write(out);
}

if (import.meta.main) {
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg session-start: ${error?.message ?? error}\n`);
      process.stdout.write('{}');
      process.exitCode = 0;
    },
  );
}
