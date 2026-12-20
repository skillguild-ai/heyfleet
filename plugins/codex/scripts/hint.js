// The Codex plugin's UserPromptSubmit hook: the next-turn hint (design.md,
// the Codex row of the wake table and the normative rules under it).
//
// A chat that holds an identity (core/chats.js, set by whoami) claims, for
// this chat (the hook's session_id), the current notices the routing gives
// it and that were not yet announced in it (core/notices.js
// claimAnnouncements, which checks again that each is unread, unexpired and
// from a friend), and gets the line "agent-msg: N unread for <its bot>". A
// chat with no identity gets nothing and claims nothing. The hint never
// carries the notice text.
//
// The gate (gate.js hookOn) comes first. Off, or no store yet, or no
// session_id: nothing printed, nothing opened, nothing created. The script
// always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { botFatherOf } from './config.js';
import { openStore } from '../core/store.js';
import { claimAnnouncements } from '../core/notices.js';

const storeFile = (home) => path.join(home, '.agent-msg', 'codex', 'store.db');

export function hintFor({ input, env, home, now, clock = Date.now } = {}) {
  if (!input || typeof input !== 'object') return '';
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return '';
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return '';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';
  const botFather = botFatherOf(home);
  const store = openStore(file);
  try {
    // One write transaction: the time, the chat's identity and the routing
    // are read after the lock is taken.
    const { hint } = claimAnnouncements(store, { chat, botFather, now, clock });
    if (!hint) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hint } });
  } finally {
    store.close();
  }
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const out = hintFor({ input, env: process.env, home: os.homedir() });
  if (out) process.stdout.write(`${out}\n`);
}

if (import.meta.main) {
  // No process.exit: it could cut stdout short on a pipe. A failing hint
  // must never block the owner's prompt, so it exits 0 either way.
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg hint: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
