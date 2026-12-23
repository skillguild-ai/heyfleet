// Orca's plugin directory shows only the first 300 characters of a plugin's
// description. On 2026-12-23 ours was longer, so its last sentence stopped in
// the middle of a word. The text stands in two files, which must say the same.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../../core/helpers/procs.js';

const MAX = 300;
const MANIFEST = 'plugins/orca/orca-plugin.json';
const CATALOG = 'orca-catalog.json';

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(repoRoot, file), 'utf8'));
const descriptionIn = {
  [MANIFEST]: () => readJson(MANIFEST).description,
  [CATALOG]: () => readJson(CATALOG).plugins.find((plugin) => plugin.source.path === 'plugins/orca')?.description,
};

for (const file of [MANIFEST, CATALOG]) {
  test(`${file}: the description of the Orca plugin has 1 to ${MAX} characters`, () => {
    const length = descriptionIn[file]()?.length ?? 0;
    assert.ok(length >= 1 && length <= MAX, `${file}: the description has ${length} characters, not 1 to ${MAX}`);
  });
}

test(`${CATALOG} and ${MANIFEST} have the same description of the Orca plugin`, () => {
  assert.equal(descriptionIn[CATALOG](), descriptionIn[MANIFEST]());
});
