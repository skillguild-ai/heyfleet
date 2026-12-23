// Running Orca's own command line from the plugin's processes.
// `orca … --json` prints one JSON value on standard output, also when it
// refuses (exit 1, checked 2026-12-19), so the output is parsed whatever the
// exit code. No shell, a time limit; it kills with SIGKILL, so a child that
// catches SIGTERM does not outlive it. The caller's signal ends it the same way.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const APP_ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca';

// Orca's own command.
//
// On Linux it is `orca-ide`: /usr/bin/orca there is the GNOME screen reader
// (Orca's docs, "Install", "The CLI command is orca-ide", read 2026-12-22). So
// `orca-ide` on PATH, else in ~/.local/bin (the AppImage puts it there), else
// ~/.local/bin/orca, which `orca-ide serve` writes when it starts. Any other
// `orca` on PATH is left alone, and so is a link that ends at the screen reader.
//
// Elsewhere: `orca` on PATH, else ~/.local/bin/orca (where a test's worker
// found it), else the app's own.
export function findOrca({ env = process.env, home, platform = process.platform, screenReader = '/usr/bin/orca' } = {}) {
  const linux = platform === 'linux';
  const command = linux ? 'orca-ide' : 'orca';
  const onPath = (env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, command));
  const local = (name) => (home ? [path.join(home, '.local', 'bin', name)] : []);
  const places = linux ? [...onPath, ...local('orca-ide'), ...local('orca')] : [...onPath, ...local('orca'), APP_ORCA];
  return places.find((file) => fs.existsSync(file) && !(linux && fs.realpathSync(file) === screenReader)) ?? null;
}

export function orcaRunner({ bin, env = process.env, timeoutMs = 15000 } = {}) {
  return (args, { signal } = {}) =>
    new Promise((resolve, reject) => {
      if (!bin) {
        reject(new Error('orca was not found'));
        return;
      }
      if (signal?.aborted) {
        reject(new Error('stopped before orca started'));
        return;
      }
      // Explicit SIGKILL: execFile's own signal option sends SIGTERM even with killSignal set.
      const stop = () => child.kill('SIGKILL');
      const child = execFile(bin, [...args, '--json'], { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, shell: false }, (error, stdout) => {
        signal?.removeEventListener('abort', stop);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(error ?? new Error('orca gave no JSON'));
        }
      });
      signal?.addEventListener('abort', stop, { once: true });
    });
}
