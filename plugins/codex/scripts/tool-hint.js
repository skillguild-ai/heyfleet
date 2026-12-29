// The Codex plugin's PostToolUse hook: a reminder inside a running turn after
// a tool call (spec harness-plugins "A Codex chat in a turn gets its reminder
// after a tool call", 2026-12-28).
//
// When the chat holds an identity and a reminder is due (an unread notice no
// reminder showed yet, also while its line still waits in the queue, or the
// chat's 5-minute retry once due), this hook adds the fixed hint
// "heyfleet: N unread for <bot>" as additionalContext, once, with no notice
// text, and records what it showed in the waker's wake row (waker.js toolSeen).
//
// It never blocks or changes the tool call or its result. Off (gate.js
// hookOn), no store yet, no session_id, no identity, or a busy store that
// cannot be read within the time limit: nothing printed, nothing claimed,
// nothing created. The script always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { fallbackOf } from './config.js';
import { openStore, inTransaction } from '../core/store.js';
import { toolSeen } from './waker.js';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const storeFile = (home) => path.join(home, '.heyfleet', 'codex', 'store.db');

function isBusy(error) {
  const code = (error?.errcode ?? 0) & 0xff;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

export function toolHintFor({ input, env, home, now, clock = Date.now, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  if (!input || typeof input !== 'object') return '';
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return '';
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return '';
  const file = storeFile(home);
  if (!fs.existsSync(file)) return '';
  let store;
  try {
    store = openStore(file, { create: false, busyTimeoutMs });
  } catch (error) {
    if (isBusy(error)) return '';
    throw error;
  }
  try {
    const hint = inTransaction(store, () => toolSeen(store, { chat, fallback: () => fallbackOf(home), now: now ?? clock() }));
    if (!hint) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: hint } });
  } catch (error) {
    if (isBusy(error)) return '';
    throw error;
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
  const out = toolHintFor({ input, env: process.env, home: os.homedir() });
  if (out) process.stdout.write(`${out}\n`);
}

if (import.meta.main) {
  // No process.exit: it could cut stdout short on a pipe. A failing hook
  // must never block or change the tool call, so it exits 0 either way.
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`heyfleet tool-hint: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
