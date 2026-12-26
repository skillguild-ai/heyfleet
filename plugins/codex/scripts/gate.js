// Whether the Codex plugin may run here (docs/design.md "Each plugin", Codex).
// It is on only in the Codex app:
//
// - Everywhere: off when any ORCA_ variable is set (including unknown or empty
//   ones) other than the computer-use launch variables (core/orca-env.js:
//   ORCA_COMPUTER_*, ORCA_APP_VERSION, ORCA_USER_DATA_PATH,
//   ORCA_WSL_HOSTS_GATE_STATE). An app started through Orca's computer use
//   stays on, while an Orca Codex chat, a desktop chat resumed inside an Orca
//   terminal, or an app started from an Orca shell stays off.
// - Tool server: its environment carries no app or Orca marker, so it is on
//   only when its parent is the Codex app's own `codex`, whose executable lies
//   inside ChatGPT.app. The terminal `codex` and Orca's `codex` live elsewhere.
// - Hooks: on only when the chat's record starts with a session_meta line
//   whose originator is "Codex Desktop" (Orca writes "orca_desktop", the
//   terminal "codex-tui", `codex exec` "codex_exec").
//
// What it cannot tell apart: the app's bundled `codex` started by hand from a
// terminal (same parent path) for the tool server; and for hooks, any program
// that writes "Codex Desktop" as its originator.
//
// Every entry point calls these before it opens the store or writes anything.

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { underOrca } from '../core/orca-env.js';

export { underOrca };

const APP_ORIGINATOR = 'Codex Desktop';
const APP_PATH = /\/ChatGPT\.app\/Contents\//;
const FIRST_LINE_LIMIT = 1024 * 1024;

export function toolServerOn({ env, parentExecutable } = {}) {
  if (underOrca(env)) return false;
  return typeof parentExecutable === 'string' && APP_PATH.test(parentExecutable);
}

// The first line of the chat's record, read in pieces up to 1 MiB.
function firstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunks = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (total < FIRST_LINE_LIMIT) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, FIRST_LINE_LIMIT - total), null);
      if (n === 0) break;
      const piece = buffer.subarray(0, n);
      const end = piece.indexOf(0x0a);
      if (end >= 0) {
        chunks.push(Buffer.from(piece.subarray(0, end)));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(Buffer.from(piece));
      total += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function originatorOf(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;
  const line = firstLine(transcriptPath);
  if (!line) return null;
  try {
    const meta = JSON.parse(line);
    if (meta?.type !== 'session_meta') return null;
    const originator = meta.payload?.originator;
    return typeof originator === 'string' ? originator : null;
  } catch {
    return null;
  }
}

export function hookOn({ env, transcriptPath } = {}) {
  if (underOrca(env)) return false;
  return originatorOf(transcriptPath) === APP_ORIGINATOR;
}

// The executable of process pid, or null: /proc/<pid>/exe where there is one
// (Linux, where ps shows a thread name such as "node-MainThread"), else what
// ps shows (the full path on macOS).
export function parentExecutable(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    // no /proc, or no such process: ask ps
  }
  try {
    const result = spawnSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const name = result.status === 0 && !result.error ? result.stdout.replace(/\r?\n$/, '') : '';
    return name === '' ? null : name;
  } catch {
    return null;
  }
}
