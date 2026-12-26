// Whether the Copilot plugin may run here (docs/design.md "Copilot plugin",
// Off-switch). It is on only in the GitHub
// Copilot desktop app:
//
// 1. Off when any ORCA_ variable is set (including unknown or empty ones)
//    other than the computer-use launch variables (core/orca-env.js:
//    ORCA_COMPUTER_*, ORCA_APP_VERSION, ORCA_USER_DATA_PATH,
//    ORCA_WSL_HOSTS_GATE_STATE). Keeps the plugin off in Orca's Copilot chats
//    and in an app started from an Orca shell, while an app started through
//    Orca's computer use stays on.
// 2. Process ancestry: walk up at most 6 processes to the nearest one named
//    `copilot-runtime` or `copilot`. On only when it is `copilot-runtime` and
//    its parent's executable is exactly the app's own `github`. The `copilot`
//    command line (for example ~/.local/bin/copilot) is off.
// 3. Hooks only: the chat record's `client_name`
//    (~/.copilot/session-state/<sessionId>/workspace.yaml) is `github/autopilot`
//    in the app and `github/cli` in the command line. Any other value present,
//    or one in a form this file does not read, keeps the hooks off; a missing
//    file or key leaves the ancestry answer.
//
// The lookups are injectable ({ env, pid, exeOf, parentOf }) so tests run
// without `ps` or the app. A lookup that fails or throws ends the walk (off). Every entry point calls this before it opens the
// store or writes anything.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { APP_EXECUTABLE } from '../core/copilot-app.js';
import { underOrca } from '../core/orca-env.js';

export { APP_EXECUTABLE, underOrca };
export const APP_CLIENT = 'github/autopilot';

const MAX_ANCESTORS = 6;
const RUNTIMES = new Set(['copilot-runtime', 'copilot']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What ps prints for one field of process pid, or null. /bin/ps by its full
// path: the launcher may run with an empty PATH.
function ps(field, pid, run) {
  try {
    const result = run('/bin/ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    return result.status === 0 && !result.error ? result.stdout : null;
  } catch {
    return null;
  }
}

// The executable of process pid, or null: /proc/<pid>/exe where there is
// one, else what ps shows (the full path on macOS). Only the line ending is
// removed: a space at either end belongs to the path.
export function exeOf(pid, { procDir = '/proc', run = spawnSync } = {}) {
  try {
    return fs.readlinkSync(path.join(procDir, String(pid), 'exe'));
  } catch {
    // no /proc, or no such process: ask ps
  }
  return ps('comm', pid, run)?.replace(/\r?\n$/, '') || null;
}

// The parent pid of process pid, or null: /proc/<pid>/stat where there is
// one, else ps.
export function parentOf(pid, { procDir = '/proc', run = spawnSync } = {}) {
  let text;
  try {
    const stat = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8');
    // pid (comm) state ppid ...; comm may hold spaces and parentheses.
    text = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
  } catch {
    text = ps('ppid', pid, run);
  }
  const digits = /^\s*(\d+)\s*$/.exec(text ?? '');
  return digits ? Number(digits[1]) : null;
}

function call(lookup, pid) {
  try {
    return lookup(pid);
  } catch {
    return null;
  }
}

const isPid = (pid) => Number.isInteger(pid) && pid > 1;

export function processOn({ env, pid = process.ppid, exeOf: exe = exeOf, parentOf: parent = parentOf } = {}) {
  if (underOrca(env)) return false;
  let p = pid;
  for (let i = 0; i < MAX_ANCESTORS && isPid(p); i++) {
    const file = call(exe, p);
    // A process it cannot read ends the walk: off.
    if (typeof file !== 'string') return false;
    const base = file.slice(file.lastIndexOf('/') + 1);
    if (RUNTIMES.has(base)) {
      if (base !== 'copilot-runtime') return false;
      const up = call(parent, p);
      return isPid(up) && call(exe, up) === APP_EXECUTABLE;
    }
    p = call(parent, p);
  }
  return false;
}

// A line that belongs to the value of the key above it: indented, or a list item.
const CONTINUES = /^(?:[ \t]|-(?:[ \t]|$))/;
const KEY = /^(?:client_name|"client_name"|'client_name')[ \t]*:(?:[ \t]+(.*))?$/;
// The same key, also in forms KEY does not read: `client_name:x`,
// `? client_name`, `!!str client_name: x`; or a quoted key with an escape.
const NAMED = /^(?:(?:\?|[!&]\S*)[ \t]+)*["']?client_name["']?[ \t]*(?::|$)|^"[^"\\]*\\/;
const NAMED_ANYWHERE = /(?<![\w-])client_name["']?\s*:/;

// client_name in the text of a workspace.yaml: null when it is not there or
// empty, '' when it is there in a form this does not read. Not a YAML parser
// (the plugin has no dependencies): it reads one top-level `key: value` line,
// key and value plain or quoted, with an optional trailing comment.
function clientNameIn(text) {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/^---(?:[ \t]+|$)/, ''))
    .filter((line) => !/^[ \t]*(?:#|$)/.test(line) && !line.startsWith('%'));
  // A {...} record, or one that is indented as a whole.
  if (/^[ \t{]/.test(lines[0] ?? '')) return NAMED_ANYWHERE.test(text) ? '' : null;
  const at = lines.flatMap((line, i) => (NAMED.test(line) ? [i] : []));
  if (at.length === 0) return null;
  const key = KEY.exec(lines[at[0]]);
  if (at.length > 1 || !key || CONTINUES.test(lines[at[0] + 1] ?? '')) return '';
  const raw = key[1] ?? '';
  const quoted = /^(?:"([^"\\]*)"|'([^']*)')[ \t]*(?:[ \t]#.*)?$/.exec(raw);
  if (quoted) return (quoted[1] ?? quoted[2]) || null;
  if (/^["'|>]/.test(raw)) return '';
  return raw.replace(/(?:^|[ \t]+)#.*$/, '').trimEnd() || null;
}

// The chat record's client_name: null when the record gives no answer (no
// UUID, no file, no such key or an empty value), '' when it names one in a
// form that is not read, which is not the app's name either.
export function clientNameOf(sessionId, { home } = {}) {
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  let text;
  try {
    text = fs.readFileSync(path.join(home ?? os.homedir(), '.copilot', 'session-state', sessionId, 'workspace.yaml'), 'utf8');
  } catch {
    return null;
  }
  return clientNameIn(text);
}

export function hookOn({ env, sessionId, home, pid, exeOf: exe, parentOf: parent } = {}) {
  if (!processOn({ env, pid, exeOf: exe, parentOf: parent })) return false;
  const client = clientNameOf(sessionId, { home });
  return client === null || client === APP_CLIENT;
}
