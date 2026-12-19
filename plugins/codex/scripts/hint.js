// The Codex plugin's UserPromptSubmit hook: the next-turn hint (design.md,
// the Codex row of the wake table and the normative rules under it).
//
// A chat bound to a bot (bind.js, PostToolUse) claims, for this chat (the
// hook's session_id), only that bot's current notices not yet announced in it
// (core/notices.js claimAnnouncements, which checks again that each is
// unread, unexpired and from a friend), and gets the line
// "agent-msg: N unread for <bot>". A chat not bound yet claims every bot's
// and gets one line per bot with news; the skill tells it to act only on its
// own bot's line. The hint never carries the notice text. Nothing claimed:
// nothing printed.
//
// The gate (gate.js hookOn) comes first. Off, or no store yet, or no
// session_id: nothing printed, nothing opened, nothing created. The script
// always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { openStore, inTransaction } from '../core/store.js';
import { chatBot } from './bind.js';
import { claimAnnouncements } from '../core/notices.js';

const storeFile = (home) => path.join(home, '.agent-msg', 'codex', 'store.db');

export function hintFor({ input, env, home, now, clock = Date.now } = {}) {
  if (!input || typeof input !== 'object') return '';
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return '';
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return '';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';
  const store = openStore(file);
  try {
    // One write transaction: the time and the chat's bot are read after the
    // lock is taken, so a notice that expired while this waited is not hinted.
    const lines = inTransaction(store, () => {
      const at = now ?? clock();
      const bound = chatBot(store, chat);
      const bots = bound
        ? [bound]
        : store.db
            .prepare(`SELECT DISTINCT to_bot FROM messages WHERE kind = 'notice' AND state = 'unread' AND expires > ? ORDER BY to_bot`)
            .all(at)
            .map((row) => row.to_bot)
            .filter((bot) => typeof bot === 'string' && bot !== '');
      const out = [];
      for (const bot of bots) {
        const { hint } = claimAnnouncements(store, { bot, chat, now: at });
        if (hint) out.push(hint);
      }
      return out;
    });
    if (lines.length === 0) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: lines.join('\n') } });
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
