// The Codex plugin's PostToolUse hook: which bot a chat is (the rule common
// to both plugins, PR 39 review round 1). Codex runs it after a call of an
// agent-msg tool (hooks.json matcher), with session_id, tool_name,
// tool_input and tool_response on stdin.
//
// A successful call of whoami or inbox naming `bot`, or of send naming
// `from`, binds the chat (session_id) to that bot in the store's state table.
// A later successful call naming another bot replaces it, with one line on
// stderr. Each such call also records the time and a sequence number, so the
// wake (waker.js) picks the chat most recently bound to a bot, the last one on
// a tie. A successful inbox call for a bot
// ends that bot's outstanding wake when the wake was queued to this chat. A
// failed call (tool_response.isError), a name that is not a bot name, another
// tool, or no session_id binds nothing.
//
// The gate (gate.js hookOn) comes first. Off, or no store yet: nothing opened,
// nothing created. The script prints nothing on stdout and always exits 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookOn } from './gate.js';
import { openStore, inTransaction } from '../core/store.js';

const BOT = /^[a-z0-9-]{1,32}$/;
const TOOL = /^mcp__agent[-_]msg__(whoami|inbox|send)$/;
const PREFIX = 'codex-chat-bot:';
const KEY = (chat) => `${PREFIX}${chat}`;
const AT_KEY = (chat) => `codex-chat-bound-at:${chat}`;
const SEQ_KEY = (chat) => `codex-chat-bound-seq:${chat}`;
const SEQ = 'codex-bind-seq';
export const WAKE_KEY = (bot) => `codex-wake:${bot}`;

const storeFile = (home) => path.join(home, '.agent-msg', 'codex', 'store.db');

export function chatBot(store, chat) {
  const bot = store.getState(KEY(chat));
  return typeof bot === 'string' && BOT.test(bot) ? bot : null;
}

// The chat most recently bound to bot, or null.
export function boundChat(store, bot) {
  const row = store.db
    .prepare(
      `SELECT substr(b.key, ${PREFIX.length + 1}) AS chat FROM state b
       LEFT JOIN state t ON t.key = 'codex-chat-bound-at:' || substr(b.key, ${PREFIX.length + 1})
       LEFT JOIN state q ON q.key = 'codex-chat-bound-seq:' || substr(b.key, ${PREFIX.length + 1})
       WHERE substr(b.key, 1, ${PREFIX.length}) = ? AND b.value = ?
       ORDER BY CAST(t.value AS INTEGER) DESC, CAST(q.value AS INTEGER) DESC LIMIT 1`,
    )
    .get(PREFIX, bot);
  return row && row.chat !== '' ? row.chat : null;
}

// The outstanding wake for bot ({chat, at}), or null.
export function wakeHold(store, bot) {
  const raw = store.getState(WAKE_KEY(bot));
  if (!raw) return null;
  try {
    const hold = JSON.parse(raw);
    return typeof hold?.chat === 'string' && Number.isFinite(hold?.at) ? hold : null;
  } catch {
    return null;
  }
}

// Ends bot's outstanding wake; with value, only if it is still that one.
export function clearWake(store, bot, value) {
  if (value === undefined) store.db.prepare('DELETE FROM state WHERE key = ?').run(WAKE_KEY(bot));
  else store.db.prepare('DELETE FROM state WHERE key = ? AND value = ?').run(WAKE_KEY(bot), value);
}

function namedCall(input) {
  const tool = typeof input.tool_name === 'string' ? TOOL.exec(input.tool_name)?.[1] : undefined;
  if (!tool) return null;
  const args = input.tool_input;
  if (!args || typeof args !== 'object') return null;
  const bot = tool === 'send' ? args.from : args.bot;
  return typeof bot === 'string' && BOT.test(bot) ? { tool, bot } : null;
}

function failed(response) {
  return response !== null && typeof response === 'object' && response.isError === true;
}

// Returns the bot now bound to the chat, or null when nothing was recorded.
// log(line) gets the line for a changed binding.
export function bindFor({ input, env, home, now, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  if (!input || typeof input !== 'object') return null;
  if (!hookOn({ env, transcriptPath: input.transcript_path })) return null;
  const chat = input.session_id;
  if (typeof chat !== 'string' || chat === '') return null;
  const call = namedCall(input);
  if (!call || failed(input.tool_response)) return null;
  const { tool, bot } = call;
  const file = storeFile(home);
  if (!fs.existsSync(file)) return null;
  const store = openStore(file);
  try {
    const before = inTransaction(store, () => {
      const old = chatBot(store, chat);
      if (old !== bot) store.setState(KEY(chat), bot);
      store.setState(AT_KEY(chat), String(now ?? Date.now()));
      // A tie on the time goes to the chat that bound last.
      const seq = Number(store.getState(SEQ) ?? 0) + 1;
      store.setState(SEQ, String(seq));
      store.setState(SEQ_KEY(chat), String(seq));
      if (tool === 'inbox' && wakeHold(store, bot)?.chat === chat) clearWake(store, bot);
      return old;
    });
    if (before && before !== bot) log(`agent-msg: chat ${chat} is now bot ${bot} (was ${before})`);
    return bot;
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
  bindFor({ input, env: process.env, home: os.homedir() });
}

if (import.meta.main) {
  // No process.exit, so stderr is not cut short. A failing binding must never
  // fail the tool call, so it exits 0 either way.
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg bind: ${error?.message ?? error}\n`);
      process.exitCode = 0;
    },
  );
}
