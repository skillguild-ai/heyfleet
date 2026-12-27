// The GitHub Copilot desktop app on this Mac: its executable, and whether the
// app itself runs (docs/design.md "Copilot plugin", "Copilot's mailroom in the Orca
// plugin").
//
// A process that the app did not start cannot tell from its own parents, as
// the gate of the Copilot plugin does, so it reads the process list. The same
// file is also the app's command line tool (`github session send …`), so a
// line counts as the app only when nothing or an option follows the path.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const APP_EXECUTABLE = '/Applications/GitHub Copilot.app/Contents/MacOS/github';

// One line of `ps -o etime=,args=`: [[dd-]hh:]mm:ss, then the command line.
const LINE = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s(.*)$/;

function appAgeMs(line) {
  const match = LINE.exec(line);
  if (!match) return null;
  const args = match[5].trim();
  if (args !== APP_EXECUTABLE && !args.startsWith(`${APP_EXECUTABLE} -`)) return null;
  const [days, hours, minutes, seconds] = match.slice(1, 5).map((n) => Number(n ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

// Returns async () => boolean: the app runs, and has for minAgeMs (an app
// that is still starting can drop a line and still exit 0, seen on 2026-12-25,
// and a wake is tried once only). A no is kept for againMs, so a notice that
// waits for a closed app does not run ps every second. Never throws.
export function copilotReady({ run = promisify(execFile), clock = Date.now, minAgeMs = 20_000, againMs = 10_000 } = {}) {
  let noAt = -Infinity;
  return async () => {
    if (Math.abs(clock() - noAt) < againMs) return false;
    try {
      const { stdout } = await run('/bin/ps', ['-xww', '-o', 'etime=,args='], {
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024,
        shell: false,
      });
      if (String(stdout).split('\n').some((line) => (appAgeMs(line) ?? -1) >= minAgeMs)) return true;
    } catch {
      // no answer is a no
    }
    noAt = clock();
    return false;
  };
}

// The press on a held mailbox row of Copilot's panel (spec chat-views "The
// panel of an app", design decision 44, 2026-12-26): the app's own link
// ghapp://sessions/<id>, where <id> is the id the plugin records for a chat,
// the hook's sessionId. The app keeps each chat under that same id (its
// sessions table and ~/.copilot/session-state/<id>/), and its code opens a
// session "explicitly opened by ID (via the ghapp://sessions/<id> deep link)"
// by it, seen in the app on 2026-12-26 and not yet tried. The user presses in
// Copilot itself, so the app is in front already. Seen opening the right chat
// in the second round of live checks; off with Copilot's panel from
// 2026-12-26, and on again with it since 2026-12-27 (core/panel.js).
const OPEN = '/usr/bin/open';
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const COPILOT_CHAT_LINK = (chat) => `ghapp://sessions/${chat}`;

// Returns async (chat) => boolean: true when `open` took the link. Only on a
// Mac, only for an id of the session's form, no shell, a time limit with
// SIGKILL. Never throws.
export function copilotOpenChat({ run = promisify(execFile), platform = process.platform, timeoutMs = 10_000 } = {}) {
  return async (chat) => {
    if (platform !== 'darwin' || typeof chat !== 'string' || !SESSION_ID.test(chat)) return false;
    try {
      await run(OPEN, [COPILOT_CHAT_LINK(chat)], { timeout: timeoutMs, killSignal: 'SIGKILL', shell: false });
      return true;
    } catch {
      return false;
    }
  };
}
