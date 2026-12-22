// Antigravity SessionStart hook (issue 31, issue 148; design.md "Each plugin":
// Antigravity). Always prints {} without opening or writing store.db.

import os from 'node:os';

export function sessionStartFor({ input, env, home, now } = {}) {
  void input;
  void env;
  void home;
  void now;
  return '{}';
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }
  const out = sessionStartFor({ input, env: process.env, home: os.homedir() });
  process.stdout.write(out);
}

if (import.meta.main) {
  main().then(
    () => { process.exitCode = 0; },
    (error) => {
      process.stderr.write(`agent-msg session-start: ${error?.message ?? error}\n`);
      process.stdout.write('{}');
      process.exitCode = 0;
    },
  );
}
