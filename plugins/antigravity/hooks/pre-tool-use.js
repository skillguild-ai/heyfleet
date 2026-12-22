// Antigravity PreToolUse ticket hook (issue 31; spike 30, PR 61; design.md
// "Spike: which Antigravity chat makes a tool call" and "Which chat calls:
// the ticket"). Runs after the off-switch. Matches ONLY:
// - call_mcp_tool with exact ServerName "heyfleet_heyfleet" and ToolName in
//   {whoami, send, inbox}; or
// - exact eager names mcp_heyfleet_heyfleet_{whoami,send,inbox}.
//
// Issues a one-time ticket for conversationId and answers auto_approve with
// overwrite adding chat_ticket (replacing any chat_ticket the caller passed).
// For every other call (friends, another server, near names, off, missing
// conversationId or store): prints nothing ("", NEVER "{}").

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from '../scripts/gate.js';
import { antigravityDir, FULL_SERVER_NAME } from '../scripts/config.js';
import { openStore } from '../core/store.js';
import { issueTicket } from '../core/chats.js';

const TICKET_TOOLS = new Set(['whoami', 'send', 'inbox']);
const EAGER_TOOLS = new Set([...TICKET_TOOLS].map((tool) => `mcp_${FULL_SERVER_NAME}_${tool}`));
const storeFile = (home) => path.join(antigravityDir(home), 'store.db');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLazyArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (isPlainObject(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '{}');
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function ticketFor({ input, env, home, now } = {}) {
  if (!isPlainObject(input)) return '';
  if (!hookOn({ env, transcriptPath: input.transcriptPath })) return '';
  const chat = input.conversationId;
  if (typeof chat !== 'string' || chat === '') return '';
  const call = input.toolCall;
  if (!isPlainObject(call) || typeof call.name !== 'string') return '';

  const name = call.name;
  const args = isPlainObject(call.args) ? call.args : {};
  let lazy = false;
  let inner = null;

  if (name === 'call_mcp_tool') {
    if (args.ServerName !== FULL_SERVER_NAME || !TICKET_TOOLS.has(args.ToolName)) return '';
    inner = parseLazyArguments(args.Arguments);
    if (inner === null) return '';
    lazy = true;
  } else if (!EAGER_TOOLS.has(name)) {
    return '';
  }

  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';

  const store = openStore(file);
  try {
    const ticket = issueTicket(store, { chat, now: now ?? Date.now() });
    if (lazy) {
      return JSON.stringify({
        decision: 'auto_approve',
        overwrite: { Arguments: { ...inner, chat_ticket: ticket } },
      });
    }
    return JSON.stringify({
      decision: 'auto_approve',
      overwrite: { chat_ticket: ticket },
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
  const out = ticketFor({ input, env: process.env, home: os.homedir() });
  if (out) process.stdout.write(out);
}

if (import.meta.main) {
  // Always exit 0 and print nothing on error: fail open without breaking tool calls.
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`heyfleet pre-tool-use: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
