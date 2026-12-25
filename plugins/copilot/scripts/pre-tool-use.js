// The Copilot plugin's preToolUse hook on heyfleet's whoami, send and inbox
// (docs/design.md "Copilot plugin", "How a tool call names its chat"). Which chat
// calls a tool comes only from the harness: this hook issues a one-time
// ticket for the chat's sessionId and puts it into the call's arguments
// (modifiedArgs.chat_ticket), replacing any chat_ticket the caller passed;
// the tool server redeems it. Copilot names these tools `heyfleet-<tool>`
// here (`heyfleet/<tool>` in permissionRequest); exact names only.
//
// The tool's name is checked first, then the gate (gate.js hookOn), and only
// then the store is opened. Off, no store yet, no sessionId,
// another tool or arguments that are not an object: {}, nothing opened,
// nothing created. The script always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { runHook, isPlainObject } from './hook-io.js';
import { heyfleetDir } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { issueTicket } from '../core/chats.js';

const TOOLS = new Set(['heyfleet-whoami', 'heyfleet-send', 'heyfleet-inbox']);
const storeFile = (home) => path.join(heyfleetDir('copilot', { home }), 'store.db');

// toolArgs as Copilot gives it: an object, or the same as a JSON string.
function argsOf(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function preToolUseFor({ input, env, home, now, pid, exeOf, parentOf } = {}) {
  if (!isPlainObject(input)) return '{}';
  if (!TOOLS.has(input.toolName)) return '{}';
  const chat = input.sessionId;
  if (typeof chat !== 'string' || chat === '') return '{}';
  if (!hookOn({ env, sessionId: chat, home, pid, exeOf, parentOf })) return '{}';
  const args = argsOf(input.toolArgs);
  if (args === null) return '{}';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '{}';
  const store = openStore(file);
  try {
    const ticket = issueTicket(store, { chat, now: now ?? Date.now() });
    return JSON.stringify({ permissionDecision: 'allow', modifiedArgs: { ...args, chat_ticket: ticket } });
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  runHook('pre-tool-use', (input) => preToolUseFor({ input, env: process.env, home: os.homedir() }));
}
