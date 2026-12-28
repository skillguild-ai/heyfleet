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
//
// Copilot sometimes brings back a chat without starting the plugin's tool
// server (docs/design.md "When Copilot did not start the tool server",
// 2026-12-27). So sessionStartAnswer, which the script runs, also looks, at a
// resume of a chat that holds an identity, for a start record of a tool
// server of this chat that runs (core/copilot-starts.js). In a healthy resume
// the server starts 0.4 to 0.7 s before this hook. With none, it looks once
// more after 1.5 s, and with still none it adds NO_TOOLS_LINE after the hint,
// which points the agent to the start tool heyfleet_start_tools (2026-12-28).
// When it cannot tell, or anything fails, it adds nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { runHook, isPlainObject } from './hook-io.js';
import { heyfleetDir } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { setTimeout as delay } from 'node:timers/promises';
import { chatIdentity, readFallback } from '../core/chats.js';
import { claimAnnouncements } from '../core/notices.js';
import { chatServerRuns } from '../core/copilot-starts.js';

// The start tool first, the user's /mcp reload second, a new chat last
// (2026-12-28): the agent calls it only for a real need.
export const NO_TOOLS_LINE =
  "heyfleet: Heyfleet's tools were not running in this chat when it came back. If you need them now, for unread notices or " +
  'because your user asked, call the tool heyfleet_start_tools once to start them again, then use them. If they still do not ' +
  'run, ask your user to type /mcp reload in this chat and send it (it restarts the tools and uses no AI turn), then try again. ' +
  'If the tools are still missing after that, they should open a new chat.';

const SECOND_LOOK_MS = 1500;

// The hint, and whether the chat holds an identity; null when the hook stays
// out (gate off, no store, no sessionId).
function claimFor({ input, env, home, now, clock, pid, exeOf, parentOf }) {
  if (!isPlainObject(input)) return null;
  const chat = input.sessionId;
  if (typeof chat !== 'string' || chat === '') return null;
  if (!hookOn({ env, sessionId: chat, home, pid, exeOf, parentOf })) return null;
  const dir = heyfleetDir('copilot', { home });
  const file = path.join(dir, 'store.db');
  if (!fs.existsSync(file)) return null;
  const store = openStore(file);
  try {
    // One write transaction: the time, the chat's identity, the fallback and
    // the routing are read after the lock is taken.
    const { hint } = claimAnnouncements(store, { chat, fallback: () => readFallback(dir), now, clock });
    return { chat, dir, hint, named: hint !== null || chatIdentity(store, chat) !== null };
  } finally {
    store.close();
  }
}

const answer = (lines) => (lines.length > 0 ? JSON.stringify({ additionalContext: lines.join('\n') }) : '{}');

export function sessionStartFor({ input, env, home, now, clock = Date.now, pid, exeOf, parentOf } = {}) {
  const claimed = claimFor({ input, env, home, now, clock, pid, exeOf, parentOf });
  return answer(claimed?.hint ? [claimed.hint] : []);
}

// What the script answers: sessionStartFor's answer, and at a resume of a
// chat with an identity whose tool server Copilot did not start, the line
// for the agent too.
export async function sessionStartAnswer({
  input, env, home, now, clock = Date.now, pid, exeOf, parentOf,
  isAlive, waitMs = SECOND_LOOK_MS, sleep = (ms) => delay(ms),
} = {}) {
  const claimed = claimFor({ input, env, home, now, clock, pid, exeOf, parentOf });
  if (!claimed) return '{}';
  const lines = claimed.hint ? [claimed.hint] : [];
  if (input.source === 'resume' && claimed.named) {
    try {
      const runs = () => chatServerRuns(claimed.dir, claimed.chat, isAlive ? { isAlive } : {});
      if (runs() === false) {
        await sleep(waitMs);
        if (runs() === false) lines.push(NO_TOOLS_LINE);
      }
    } catch {
      // no answer is no line
    }
  }
  return answer(lines);
}

if (import.meta.main) {
  runHook('session-start', (input) => sessionStartAnswer({ input, env: process.env, home: os.homedir() }));
}
