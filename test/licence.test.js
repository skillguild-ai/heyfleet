// The licence is MIT everywhere: in the two LICENSE files, in every manifest, and in the npm package.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { packedFiles } from './core/helpers/npm-pack.js';
import { repoRoot } from './core/helpers/procs.js';

const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const COPYRIGHT = 'Copyright (c) 2026 The heyfleet authors';
const MIT = `MIT License

${COPYRIGHT}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

test('LICENSE is the standard MIT text, word for word, with the copyright line of the authors', () => {
  const words = (text) => text.trim().split(/\s+/);
  const text = read('LICENSE');
  assert.deepEqual(words(text), words(MIT));
  assert.ok(text.split(/\r?\n/).includes(COPYRIGHT), 'the copyright line stands on a line of its own');
});

test('plugins/orca/LICENSE is identical to LICENSE', () => {
  assert.equal(read('plugins/orca/LICENSE'), read('LICENSE'));
});

test('every manifest says MIT', () => {
  for (const rel of [
    'package.json',
    'plugins/antigravity/plugin.json',
    'plugins/codex/plugin.json',
    'plugins/copilot/plugin.json',
    'plugins/claude-code/.claude-plugin/plugin.json',
    'plugins/orca/orca-plugin.json',
  ]) {
    assert.equal(JSON.parse(read(rel)).license, 'MIT', rel);
  }
  for (const rel of ['.claude-plugin/marketplace.json', '.github/plugin/marketplace.json']) {
    const { plugins } = JSON.parse(read(rel));
    assert.ok(plugins.length > 0, `${rel} lists a plugin`);
    for (const plugin of plugins) assert.equal(plugin.license, 'MIT', `${rel}: ${plugin.name}`);
  }
});

test('the npm package holds both LICENSE files', (t) => {
  const files = packedFiles(t);
  for (const rel of ['LICENSE', 'plugins/orca/LICENSE']) assert.ok(files.includes(rel), `the package holds ${rel}`);
});
