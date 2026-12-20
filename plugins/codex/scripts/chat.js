// The Codex plugin's PreToolUse hook on the agent-msg tools whoami, send and
// inbox (issue 43; design.md "Chat identity, routing and reply-to"). Which
// chat calls a tool comes only from the harness: this hook issues a one-time
// ticket for the chat's session_id and puts it into the call's input
// (updatedInput, chat_ticket), replacing any chat_ticket the caller passed;
// the tool server redeems it. Codex takes updatedInput only together with
// permissionDecision "allow" (its hooks docs, read 2026-12-19), so the hook
// allows these three calls.
//
// The gate (gate.js hookOn) comes first. Off, no store yet, no session_id,
// or another tool: nothing printed, nothing opened, nothing created. The
// script always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { openStore } from '../core/store.js';
import { issueTicket } from '../core/chats.js';

const TOOL = /^mcp__agent[-_]msg__(whoami|inbox|send)$/;
const storeFile = (home) => path.join(home, '.agent-msg', 'codex', 'store.db');

export function chatFor({ input, env, home, now } = {}) {
  if (!input || typeof input !== 'object') return '';
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return '';
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return '';
  if (typeof input.tool_name !== 'string' || !TOOL.test(input.tool_name)) return '';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const store = openStore(file);
  try {
    const ticket = issueTicket(store, { chat, now: now ?? Date.now() });
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...args, chat_ticket: ticket } },
    });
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
  const out = chatFor({ input, env: process.env, home: os.homedir() });
  if (out) process.stdout.write(`${out}\n`);
}

if (import.meta.main) {
  // No process.exit, so stdout is not cut short. A failing hook must never
  // break the tool call, so it exits 0 either way.
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg chat: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
