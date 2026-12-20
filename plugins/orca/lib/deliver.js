// One Orca mail for one notice, sent from a terminal the plugin opens itself
// (issue 17.1; spec harness-plugins "Orca plugin is Orca's mailroom";
// design.md, the Orca row of the wake table and "Spike: Orca wake").
//
// The plugin's worker has no sender of its own (`no_active_sender_terminal`,
// task 4), so the send runs in a background terminal: openTerminal is the
// worker's terminal.create in the receiving bot's folder workspace. The
// command line is typed into a login shell, so only fixed words, checked ids
// and this module's own file paths reach it; the notice text goes only into
// the body file. The send's standard output, standard error and exit code go
// to three files; the exit code file appears whole (written, then renamed).
//
// Outcomes, from the exit code and standard output only (a refused send
// writes its JSON to standard output and an `error:` line to standard error,
// checked 2026-12-19):
// - delivered: exit 0 and `ok: true` with a messageId;
// - refused: a non-zero exit and `ok: false` with an error code (Orca said no);
// - uncertain: anything else, or no exit code within timeoutMs;
// - failed: nothing was sent (a bad id or path, the files could not be
//   written, or opening the terminal failed). A terminal that opened but
//   gave no id may still run the send: its result is read as above.
// Only a result there by the deadline counts; a message id or error code
// must not be blank.
// The terminal this opened is closed in every case; its files are removed.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const SUBJECT = 'agent-msg notice';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_PATH = /^\/[^'\n\r\0]*$/;

const quote = (file) => `'${file}'`;

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function readExit(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

const filled = (value) => typeof value === 'string' && value.trim() !== '';

export function judge(exit, out) {
  if (exit === 0 && out?.ok === true && filled(out.result?.messageId)) {
    return { outcome: 'delivered', messageId: out.result.messageId };
  }
  if (exit !== null && exit !== 0 && out?.ok === false && filled(out.error?.code)) {
    return { outcome: 'refused', errorCode: out.error.code };
  }
  return { outcome: 'uncertain' };
}

export async function deliverMail({
  orcaBin,
  botId,
  chatId = null,
  text,
  path: where,
  dir,
  openTerminal,
  closeTerminal,
  timeoutMs = 60000,
  pollMs = 250,
} = {}) {
  if (typeof botId !== 'string' || !UUID.test(botId)) return { outcome: 'failed' };
  if (chatId !== null && (typeof chatId !== 'string' || !UUID.test(chatId))) return { outcome: 'failed' };
  if (typeof text !== 'string' || text === '') return { outcome: 'failed' };
  if (![orcaBin, dir].every((p) => typeof p === 'string' && SAFE_PATH.test(p))) return { outcome: 'failed' };

  const base = path.join(dir, randomBytes(8).toString('hex'));
  const files = { body: `${base}.body`, out: `${base}.out`, err: `${base}.err`, exit: `${base}.exit` };
  const made = [files.body, files.out, files.err, files.exit, `${files.exit}.tmp`];
  let terminalId = null;
  try {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(files.body, text, { mode: 0o600, flag: 'wx' });
    } catch {
      return { outcome: 'failed' }; // nothing was sent
    }
    const chat = chatId ? ` --chat ${chatId}` : '';
    const command =
      `${quote(orcaBin)} orchestration send --to bot:${botId}${chat} --type handoff --subject ${quote(SUBJECT)} ` +
      `--body-file ${quote(files.body)} --json > ${quote(files.out)} 2> ${quote(files.err)}; ` +
      `echo $? > ${quote(`${files.exit}.tmp`)}; mv ${quote(`${files.exit}.tmp`)} ${quote(files.exit)}`;
    const end = Date.now() + timeoutMs;
    try {
      const opened = await openTerminal({ path: where, title: 'agent-msg', command });
      // Handed to a terminal, but no id came back: the send may run, so its
      // result is still read; there is nothing to close.
      const id = opened?.terminalId;
      terminalId = typeof id === 'string' && id !== '' ? id : null;
    } catch {
      return { outcome: 'failed' }; // no terminal was opened
    }
    // Only a result that is there by the deadline counts.
    for (;;) {
      if (fs.existsSync(files.exit)) {
        if (Date.now() > end) return { outcome: 'uncertain' };
        return judge(readExit(files.exit), readJson(files.out));
      }
      const left = end - Date.now();
      if (left <= 0) return { outcome: 'uncertain' };
      await delay(Math.min(pollMs, left));
    }
  } finally {
    if (terminalId !== null) {
      try {
        await closeTerminal(terminalId);
      } catch {
        // closing is tidying; the outcome stands
      }
    }
    for (const file of made) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // tidying only; the outcome stands
      }
    }
  }
}
