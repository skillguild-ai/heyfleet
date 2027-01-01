// The Codex plugin's UserPromptSubmit hook: the next-turn hint (docs/design.md,
// the Codex row of the wake table and the normative rules under it).
//
// A chat that holds an identity (core/chats.js, set by whoami) claims, for
// this chat (the hook's session_id), the current notices the routing gives
// it and that were not yet announced in it (core/notices.js
// claimAnnouncements, which checks again that each is unread, unexpired and
// from a friend), and gets the line "heyfleet: N unread for <its bot>". A
// chat with no identity gets nothing and claims nothing. The hint never
// carries the notice text.
//
// The hook also tells the waker what it saw (waker.js promptSeen):
// that this chat is active, and that a queued line of ours has started. A line
// of ours that starts when the chat has nothing unread is stopped here, before
// the model runs: `codex queue` cannot take a line back.
//
// The gate (gate.js hookOn) comes first. Off, or no store yet, or no
// session_id: nothing printed, nothing opened, nothing created. The script
// always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { fallbackOf } from './config.js';
import { openStore, inTransaction } from '../core/store.js';
import { chatIdentity } from '../core/chats.js';
import { claimAnnouncements, listUnread } from '../core/notices.js';
import { isWakeMessage, promptSeen, retireNamelessWake } from './waker.js';

const storeFile = (home) => path.join(home, '.heyfleet', 'codex', 'store.db');

export function hintFor({ input, env, home, now, clock = Date.now } = {}) {
  if (!input || typeof input !== 'object') return '';
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return '';
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return '';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';
  const store = openStore(file);
  try {
    // One write transaction: the time, the chat's identity, the fallback and
    // the routing are read after the lock is taken.
    const { hint, stop, unread } = inTransaction(store, () => {
      const at = now ?? clock();
      if (!chatIdentity(store, chat)) {
        const ours = isWakeMessage(input.prompt);
        if (ours) retireNamelessWake(store, { chat, prompt: input.prompt, now: at });
        return { hint: null, stop: ours, unread: 0 };
      }
      const fallback = fallbackOf(home);
      const { hint, unread } = claimAnnouncements(store, { chat, fallback, now: at });
      const unreadIds = unread > 0 ? listUnread(store, { chat, fallback, now: at }).map((notice) => notice.messageId) : [];
      return { hint, stop: promptSeen(store, { chat, prompt: input.prompt, unread, unreadIds, now: at }), unread };
    });
    if (stop) {
      const reason = unread === 0
        ? 'heyfleet: nothing unread any more, so this wake is not needed.'
        : 'heyfleet: already shown in this chat, so this wake is not needed.';
      return JSON.stringify({ decision: 'block', reason });
    }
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
      process.stderr.write(`heyfleet hint: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
