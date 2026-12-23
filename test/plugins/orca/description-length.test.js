// Orca's plugin directory shows only the first 300 characters of a plugin's
// description. On 2026-12-23 ours was longer, so its last sentence stopped in
// the middle of a word.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../../core/helpers/procs.js';

const MAX = 300;
const itself = (manifest) => manifest;
const orcaPlugin = (catalog) => catalog.plugins.find((plugin) => plugin.source.path === 'plugins/orca');

for (const [file, pluginIn] of [['plugins/orca/orca-plugin.json', itself], ['orca-catalog.json', orcaPlugin]]) {
  test(`${file}: the description of the Orca plugin has 1 to ${MAX} characters`, () => {
    const plugin = pluginIn(JSON.parse(fs.readFileSync(path.join(repoRoot, file), 'utf8')));
    const length = plugin?.description?.length ?? 0;
    assert.ok(length >= 1 && length <= MAX, `${file}: the description has ${length} characters, not 1 to ${MAX}`);
  });
}
