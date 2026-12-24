// The Copilot plugin's permissionRequest hook (docs/design.md "Copilot plugin",
// "How a tool call names its chat"). In a test on 2026-12-20, preToolUse's
// allow alone did not skip Copilot's approval card; this hook's
// {"behavior":"allow"} did. So it allows heyfleet's own whoami, send and
// inbox, and nothing else: friends keeps Copilot's approval (adding a friend
// is the owner's act), as do other servers and near names (exact match only).
//
// The tool's name is checked first, then the gate (gate.js hookOn). It opens
// no store. Anything else, or off: {}. The script always exits 0.

import os from 'node:os';
import { hookOn } from './gate.js';
import { runHook, isPlainObject } from './hook-io.js';

const ALLOWED = new Set(['heyfleet/whoami', 'heyfleet/send', 'heyfleet/inbox']);

export function permissionRequestFor({ input, env, home, pid, exeOf, parentOf } = {}) {
  if (!isPlainObject(input)) return '{}';
  if (!ALLOWED.has(input.toolName)) return '{}';
  if (!hookOn({ env, sessionId: input.sessionId, home, pid, exeOf, parentOf })) return '{}';
  return JSON.stringify({ behavior: 'allow' });
}

if (import.meta.main) {
  runHook('permission-request', (input) => permissionRequestFor({ input, env: process.env, home: os.homedir() }));
}
