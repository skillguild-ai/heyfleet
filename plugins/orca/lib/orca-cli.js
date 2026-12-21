// Running Orca's own command line from the plugin's processes (issue 17.1).
// `orca … --json` prints one JSON value on standard output, also when it
// refuses (exit 1, checked 2026-12-19), so the output is parsed whatever the
// exit code. No shell, a time limit; it kills with SIGKILL, so a child that
// catches SIGTERM does not outlive it.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const APP_ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca';

// The orca executable: on PATH, else ~/.local/bin/orca (where the spike's
// worker found it), else the app's own.
export function findOrca({ env = process.env, home } = {}) {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, 'orca');
    if (fs.existsSync(file)) return file;
  }
  for (const file of [home && path.join(home, '.local', 'bin', 'orca'), APP_ORCA]) {
    if (file && fs.existsSync(file)) return file;
  }
  return null;
}

export function orcaRunner({ bin, env = process.env, timeoutMs = 15000 } = {}) {
  return (args) =>
    new Promise((resolve, reject) => {
      if (!bin) {
        reject(new Error('orca was not found'));
        return;
      }
      execFile(bin, [...args, '--json'], { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, shell: false }, (error, stdout) => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(error ?? new Error('orca gave no JSON'));
        }
      });
    });
}
