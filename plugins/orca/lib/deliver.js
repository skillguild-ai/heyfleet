// One Orca mail for one notice, sent from a terminal the plugin opens itself
// (spec harness-plugins "Orca plugin is Orca's mailroom";
// docs/design.md, the Orca row of the wake table).
//
// The plugin's worker has no sender of its own (`no_active_sender_terminal`,
// seen in a test), so the send runs in a background terminal: openTerminal is the
// worker's terminal.create in the receiving bot's folder workspace. The
// command line is typed into a login shell, so only fixed words, checked ids
// and this module's own file paths reach it; the notice text goes only into
// the body file. Passing `--from 'Heyfleet'` names Heyfleet on Orca's chat row
// instead of Orca deriving a sender name from the background terminal's live
// title (worked out from Orca 1.4.328, 2026-12-31: Orca drops `title` on a
// background plugin terminal without `saveTitle` and stages >512-byte POSIX
// startup commands as `. <script>`, so a shell title hook sets the live title
// to `.`). The send's standard output, standard error and exit code go
// to three files; the exit code file appears whole (written, then renamed).
//
// Outcomes, from the exit code and standard output only (a refused send
// writes its JSON to standard output and an `error:` line to standard error,
// checked 2026-12-19):
// - delivered: exit 0 and `ok: true` with a messageId;
// - refused: a non-zero exit and `ok: false` with an error code (Orca said no);
// - uncertain: anything else, no exit code within timeoutMs, or openTerminal
//   does not answer by the deadline (the terminal may still open and send; if
//   it answers late with an id, closeTerminal is called then without waiting);
// - failed: nothing was sent (a bad id or path, the files could not be
//   written, or openTerminal rejected before we gave up on it). A terminal that
//   opened but gave no id may still run the send: its result is read as above.
// Only a result there by the deadline counts; a message id or error code
// must not be blank.
// The terminal this opened is closed in every case, bounded by the same
// deadline (a close that does not answer in time is dropped); its files are
// removed. Without them the command line cannot send any more: the shell finds
// no place for its output files.
//
// signal: the mailroom stops. The send is not waited for: a
// result that is there is judged, else the outcome is uncertain, and its
// terminal is closed. The terminal's id (when it is still opening) and the
// close get STOP_MS together, so the mailroom can give up its lease in time.
//
// Time: every clock reading goes through `now` and every wait through
// `sleep(ms, { signal, ref })`, by default Date.now and the setTimeout of
// node:timers/promises, looked up at each call so that mocked timers reach it.
// A test gives its own, to drive the deadline itself (2026-12-29).

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import timersPromises from 'node:timers/promises';

export const FROM = 'Heyfleet';
export const SUBJECT = 'Heyfleet notice';
export const STOP_MS = 2000;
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

const TIMED_OUT = Symbol('timed-out');
const STOPPED = Symbol('stopped');

function raceDeadline(promise, end, stopped, { now, sleep }) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  const left = end - now();
  if (left <= 0) return Promise.resolve(TIMED_OUT);
  const cancel = new AbortController();
  const timeout = sleep(left, { signal: cancel.signal, ref: false }).then(
    () => TIMED_OUT,
    () => TIMED_OUT, // cancelled once the race is over
  );
  return Promise.race(stopped ? [guarded, timeout, stopped] : [guarded, timeout]).finally(() => cancel.abort());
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
  signal,
  now = Date.now,
  sleep = (ms, options) => timersPromises.setTimeout(ms, undefined, options),
} = {}) {
  if (typeof botId !== 'string' || !UUID.test(botId)) return { outcome: 'failed' };
  if (chatId !== null && (typeof chatId !== 'string' || !UUID.test(chatId))) return { outcome: 'failed' };
  if (typeof text !== 'string' || text === '') return { outcome: 'failed' };
  if (![orcaBin, dir].every((p) => typeof p === 'string' && SAFE_PATH.test(p))) return { outcome: 'failed' };

  if (signal?.aborted) return { outcome: 'failed' }; // nothing was sent

  const runDir = path.join(dir, randomBytes(8).toString('hex'));
  const files = {
    body: path.join(runDir, 'mail.body'),
    out: path.join(runDir, 'mail.out'),
    err: path.join(runDir, 'mail.err'),
    exit: path.join(runDir, 'mail.exit'),
  };
  let createdDir = false;
  let terminalId = null;
  let end = 0;
  let onAbort;
  const time = { now, sleep };
  const stopped = signal && new Promise((resolve) => {
    onAbort = () => resolve(STOPPED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // Waits for a promise until the deadline; a stop brings the deadline near.
  const bounded = async (promise) => {
    const first = await raceDeadline(promise, end, stopped, time);
    if (first !== STOPPED) return first;
    end = Math.min(end, now() + STOP_MS);
    return raceDeadline(promise, end, undefined, time);
  };
  try {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(runDir, { mode: 0o700 });
      createdDir = true;
      fs.writeFileSync(files.body, text, { mode: 0o600, flag: 'wx' });
    } catch {
      return { outcome: 'failed' }; // nothing was sent
    }
    const chat = chatId ? ` --chat ${chatId}` : '';
    const command =
      `${quote(orcaBin)} orchestration send --to bot:${botId}${chat} --from ${quote(FROM)} --type handoff --subject ${quote(SUBJECT)} ` +
      `--body-file ${quote(files.body)} --json > ${quote(files.out)} 2> ${quote(files.err)}; ` +
      `echo $? > ${quote(`${files.exit}.tmp`)}; mv ${quote(`${files.exit}.tmp`)} ${quote(files.exit)}`;
    end = now() + timeoutMs;
    try {
      const opening = Promise.resolve(openTerminal({ path: where, title: 'Heyfleet', command }));
      const opened = await bounded(opening);
      if (opened === TIMED_OUT) {
        opening.then(
          (late) => {
            const lateId = late?.terminalId;
            if (typeof lateId === 'string' && lateId !== '') {
              try {
                Promise.resolve(closeTerminal(lateId)).catch(() => {});
              } catch {
                // closing is tidying; the outcome stands
              }
            }
          },
          () => {},
        );
        return { outcome: 'uncertain' };
      }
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
        if (now() > end) return { outcome: 'uncertain' };
        return judge(readExit(files.exit), readJson(files.out));
      }
      const left = end - now();
      if (left <= 0 || signal?.aborted) return { outcome: 'uncertain' };
      await sleep(Math.min(pollMs, left), { signal }).catch(() => {}); // a stop ends the pause
    }
  } finally {
    if (terminalId !== null) {
      try {
        await bounded(closeTerminal(terminalId));
      } catch {
        // closing is tidying; the outcome stands
      }
    }
    if (createdDir) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
      } catch {
        // tidying only; the outcome stands
      }
    }
    signal?.removeEventListener('abort', onAbort);
  }
}
