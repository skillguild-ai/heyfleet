// Antigravity PreInvocation hook (issue 31; design.md "Each plugin":
// Antigravity, Wake-off). Records the seen chat in state (never touches
// `chats`), and ONLY at invocationNum === 0 checks and claims current notices
// for this chat under one write transaction (reading the fallback inside the
// lock). Prints the exact injectSteps shape only if it claimed at least one
// notice; otherwise prints {}.
// Off outside the Antigravity desktop app or under ORCA_*: opens nothing,
// creates nothing, claims nothing, prints {}.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from '../scripts/gate.js';
import { antigravityDir, fallbackOf } from '../scripts/config.js';
import { openStore, inTransaction } from '../core/store.js';
import { claimAnnouncements } from '../core/notices.js';

const storeFile = (home) => path.join(antigravityDir(home), 'store.db');

export function preInvocationFor({ input, env, home, now, clock = Date.now } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '{}';
  if (!hookOn({ env, transcriptPath: input.transcriptPath })) return '{}';
  const chat = input.conversationId;
  if (typeof chat !== 'string' || chat === '') return '{}';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '{}';
  const store = openStore(file);
  try {
    return inTransaction(store, () => {
      store.setState(
        `antigravity-chat:${chat}`,
        JSON.stringify({ conversationId: chat, transcriptPath: input.transcriptPath, seenAt: now ?? clock() }),
      );
      if (input.invocationNum !== 0) return '{}';
      const { hint } = claimAnnouncements(store, {
        chat,
        fallback: () => fallbackOf(home),
        now,
        clock,
      });
      if (!hint) return '{}';
      return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: hint } }] });
    });
  } finally {
    store.close();
  }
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
  const out = preInvocationFor({ input, env: process.env, home: os.homedir() });
  process.stdout.write(out);
}

if (import.meta.main) {
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg pre-invocation: ${error?.message ?? error}\n`);
      process.stdout.write('{}');
      process.exitCode = 0;
    },
  );
}
