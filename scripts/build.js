// Copies core/ into each plugin folder, so every installed plugin carries its
// own copy of the shared core (design.md, "Each plugin": Packaging).
// Usage: node scripts/build.js [root]   (root defaults to this repo)
import { cpSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function build(root) {
  const core = join(root, 'core');
  if (!existsSync(core) || !statSync(core).isDirectory()) {
    throw new Error(`No core/ folder at ${core}`);
  }
  const plugins = join(root, 'plugins');
  for (const entry of readdirSync(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = join(plugins, entry.name, 'core');
    rmSync(target, { recursive: true, force: true });
    cpSync(core, target, { recursive: true });
  }
}

if (import.meta.main) {
  try {
    build(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
