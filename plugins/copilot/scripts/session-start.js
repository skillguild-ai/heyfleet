// The Copilot plugin's sessionStart hook: the hint when a chat starts or
// resumes (docs/design.md "Copilot plugin", "When a wake did not work"). Copilot drops
// a command userPromptSubmitted hook's output, so this is the plugin's only
// hint. A chat that holds an identity (core/chats.js, set by whoami) claims,
// for this chat (the hook's sessionId), the current notices the routing gives
// it that were not yet announced in it (core/notices.js claimAnnouncements),
// and gets "heyfleet: N unread for <its name>" only when at least one was
// newly claimed. A chat with no identity gets nothing and claims nothing. The
// hint never carries notice text.
//
// The gate (gate.js hookOn) comes first. Off, no store yet, or no sessionId:
// {}, nothing opened, nothing created. The script always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { runHook, isPlainObject } from './hook-io.js';
import { heyfleetDir } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { readFallback } from '../core/chats.js';
import { claimAnnouncements } from '../core/notices.js';

export function sessionStartFor({ input, env, home, now, clock = Date.now, pid, exeOf, parentOf } = {}) {
  if (!isPlainObject(input)) return '{}';
  const chat = input.sessionId;
  if (typeof chat !== 'string' || chat === '') return '{}';
  if (!hookOn({ env, sessionId: chat, home, pid, exeOf, parentOf })) return '{}';
  const dir = heyfleetDir('copilot', { home });
  const file = path.join(dir, 'store.db');
  if (!fs.existsSync(file)) return '{}';
  const store = openStore(file);
  try {
    // One write transaction: the time, the chat's identity, the fallback and
    // the routing are read after the lock is taken.
    const { hint } = claimAnnouncements(store, { chat, fallback: () => readFallback(dir), now, clock });
    return hint ? JSON.stringify({ additionalContext: hint }) : '{}';
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  runHook('session-start', (input) => sessionStartFor({ input, env: process.env, home: os.homedir() }));
}
