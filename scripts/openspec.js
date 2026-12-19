// Runs the pinned OpenSpec CLI with its usage statistics switched off.
// Every npm script that runs OpenSpec goes through this file, so the switch
// holds on macOS, Linux and Windows alike (no shell syntax for env vars).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(
  new URL('../node_modules/@fission-ai/openspec/bin/openspec.js', import.meta.url),
);

const result = spawnSync(process.execPath, [bin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, OPENSPEC_TELEMETRY: '0' },
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
