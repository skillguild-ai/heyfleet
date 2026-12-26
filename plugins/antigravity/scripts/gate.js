// Whether the Antigravity plugin may run here (docs/design.md "Each plugin",
// Antigravity). On only in Google's Antigravity desktop
// app:
//
// - Everywhere: off when any ORCA_ variable is set (including unknown or empty
//   ones) other than the computer-use launch variables (core/orca-env.js:
//   ORCA_COMPUTER_*, ORCA_APP_VERSION, ORCA_USER_DATA_PATH,
//   ORCA_WSL_HOSTS_GATE_STATE).
// - Hooks: on only when transcriptPath lies under an `antigravity` directory
//   segment and not `antigravity-cli` or `antigravity-ide`.
// - Tool server: its environment carries no app marker, so it is on only when
//   its parent executable is Antigravity.app's language_server.
// - Sidecar: runs only in the app, and off under any non-launch ORCA_ variable.
//
// Every entry point checks this first, before opening the store or writing.

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { underOrca } from '../core/orca-env.js';

export { underOrca };

const APP_LANGUAGE_SERVER = /\/Antigravity\.app\/Contents\/.*language_server$/;
const APP_TRANSCRIPT = /(?:^|[\\/])antigravity[\\/]/;
const NON_APP_TRANSCRIPT = /(?:^|[\\/])antigravity-(?:cli|ide)[\\/]/;

export function isAppTranscript(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return false;
  if (NON_APP_TRANSCRIPT.test(transcriptPath)) return false;
  return APP_TRANSCRIPT.test(transcriptPath);
}

export function hookOn({ env, transcriptPath } = {}) {
  if (underOrca(env)) return false;
  return isAppTranscript(transcriptPath);
}

export function toolServerOn({ env, parentExecutable } = {}) {
  if (underOrca(env)) return false;
  return typeof parentExecutable === 'string' && APP_LANGUAGE_SERVER.test(parentExecutable);
}

export function sidecarOn({ env } = {}) {
  return !underOrca(env);
}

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
    if (name !== '') return name;
  } catch {
    // ps unavailable or blocked (e.g. macOS Seatbelt sandbox)
  }
  if (pid === process.pid) return process.execPath;
  return null;
}
