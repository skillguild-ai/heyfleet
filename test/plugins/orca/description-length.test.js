// Orca's plugin directory shows only the first 300 characters of a plugin's
// description. On 2026-12-23 ours was longer, so its last sentence stopped in
// the middle of a word. The text stands in two files, which must say the same.
// The first 200 characters must make sense alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../../core/helpers/procs.js';

const MAX = 300;
const SHORT = 200;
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

// The sentences that end within the first SHORT characters.
function shortText(text) {
  const ends = [...text.matchAll(/[.!?](?=\s|$)/g)].map((m) => m.index + 1).filter((end) => end <= SHORT);
  return text.slice(0, ends.at(-1) ?? 0);
}

test(`only a sentence that ends within ${SHORT} characters counts as short text`, () => {
  const long = (length) => `${'x'.repeat(length - 1)}.`;
  assert.equal(shortText(`One 1.5. ${long(191)} Two.`), `One 1.5. ${long(191)}`, `the second ends at ${SHORT}`);
  assert.equal(shortText(`One 1.5. ${long(192)} Two.`), 'One 1.5.', `the second ends at ${SHORT + 1}`);
  assert.equal(shortText(`${'x'.repeat(198)}1.5 and more.`), '', 'a point in a number ends no sentence');
});

test(`${MANIFEST}: the sentences within the first ${SHORT} characters say what the plugin is`, () => {
  const short = shortText(descriptionIn[MANIFEST]() ?? '');
  for (const word of [/\bagents?\b/i, /\bapps?\b/i, /\bOrca\b/]) {
    assert.match(short, word, `the whole sentences within ${SHORT} characters are ${JSON.stringify(short)}`);
  }
});
