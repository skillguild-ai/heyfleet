// Copies core/ into each plugin folder, so every installed plugin carries its
// own copy of the shared core (docs/design.md, "Each plugin": Packaging), and when
// package.json is present syncs its version into every plugin manifest and
// .github/plugin/marketplace.json.
// Usage: node scripts/build.js [root]   (root defaults to this repo)
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersion } from '../core/version.js';

const PLUGIN_MANIFESTS = ['plugin.json', '.claude-plugin/plugin.json', 'orca-plugin.json'];

function readPackageVersion(root) {
  const pkgFile = join(root, 'package.json');
  if (!existsSync(pkgFile)) return null;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid package.json at ${pkgFile}: ${error.message}`);
  }
  const version = parseVersion(pkg?.version);
  if (version === null) {
    throw new Error(`Missing or invalid version in ${pkgFile}`);
  }
  return version;
}

function syncPluginManifest(pluginDir, version) {
  for (const rel of PLUGIN_MANIFESTS) {
    const file = join(pluginDir, rel);
    if (!existsSync(file)) continue;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (doc.version !== version) {
      doc.version = version;
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
  }
}

function syncMarketplace(root, version) {
  const file = join(root, '.github', 'plugin', 'marketplace.json');
  if (!existsSync(file)) return;
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  let changed = false;
  if (doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata) && doc.metadata.version !== version) {
    doc.metadata.version = version;
    changed = true;
  }
  if (Array.isArray(doc.plugins)) {
    for (const entry of doc.plugins) {
      if (entry && typeof entry === 'object' && entry.version !== version) {
        entry.version = version;
        changed = true;
      }
    }
  }
  if (changed) writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

export function build(root) {
  const core = join(root, 'core');
  if (!existsSync(core) || !statSync(core).isDirectory()) {
    throw new Error(`No core/ folder at ${core}`);
  }
  const version = readPackageVersion(root);
  const plugins = join(root, 'plugins');
  for (const entry of readdirSync(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pluginDir = join(plugins, entry.name);
    const target = join(pluginDir, 'core');
    rmSync(target, { recursive: true, force: true });
    cpSync(core, target, { recursive: true });
    if (version !== null) syncPluginManifest(pluginDir, version);
  }
  if (version !== null) syncMarketplace(root, version);
}

if (import.meta.main) {
  try {
    build(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
