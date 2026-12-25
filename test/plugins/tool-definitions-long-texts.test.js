// The tool definitions say what step 1 of the change
// hand-over-jobs-with-trust-per-friend made true: a text has at most 7,500 bytes
// (500 characters only for an older version on the other side), and `inbox`
// gives one message for each call and takes an optional `id`. Checked in
// core/tool-server.js and in every plugin's copy, which the build writes and the
// servers of Orca and Antigravity hand on as they are.
// Spec: secure-messages "Plain, short text only"; message-delivery "One message
// at a time".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../core/helpers/procs.js';

const COPIES = [
  'core/tool-server.js',
  ...fs.readdirSync(path.join(repoRoot, 'plugins'))
    .filter((name) => fs.existsSync(path.join(repoRoot, 'plugins', name, 'core', 'tool-server.js')))
    .map((name) => `plugins/${name}/core/tool-server.js`),
];

test('every plugin has a copy of the tool server', () => {
  for (const name of ['antigravity', 'claude-code', 'codex', 'copilot', 'orca']) {
    assert.ok(COPIES.includes(`plugins/${name}/core/tool-server.js`), name);
  }
});

// The sentences of a text that name the number 500 (not the 500 in 2,500 or 7,500).
const with500 = (text) => text.split(/(?<=[.;:])\s+/).filter((s) => /(?<![\d,])500\b/.test(s));

for (const rel of COPIES) {
  test(`${rel}: send names 7,500 bytes, and 500 characters only as what an older version takes`, async () => {
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, rel)).href);
    const send = TOOL_DEFINITIONS.find((d) => d.name === 'send');
    const body = send.inputSchema.properties.body.description;
    for (const [what, text] of [['description', send.description], ['body', body]]) {
      assert.match(text, /\b7,500 bytes\b/, `${what}: ${text}`);
      assert.doesNotMatch(text, /\bat most 500 characters\b(?![^.]*\b(older|version)\b)/i, `${what}: ${text}`);
      for (const sentence of with500(text)) assert.match(sentence, /\b(older|version)\b/i, `${what}: 500 only for an older version: ${sentence}`);
    }
    assert.match(`${send.description}\n${body}`, /2,500 Chinese characters/, 'about 2,500 Chinese characters');
    assert.doesNotMatch(`${send.description}\n${body}`, /\bparts?\b|\bsplit\b/i, 'nothing is split');
  });

  test(`${rel}: inbox takes an optional string id and says that each call gives one message`, async () => {
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, rel)).href);
    const { description, inputSchema } = TOOL_DEFINITIONS.find((d) => d.name === 'inbox');
    assert.deepEqual(Object.keys(inputSchema.properties).sort(), ['id', 'start'], 'id, and start since step 5');
    assert.equal(inputSchema.properties.id.type, 'string');
    assert.ok(!(inputSchema.required ?? []).includes('id'), 'id is optional');
    assert.match(description, /\bone (unread )?(message|notice)\b/i, description);
    assert.doesNotMatch(description, /\bparts?\b/i, description);
  });
}

test('the plugin copies define the same tools as core/tool-server.js', async () => {
  const strip = (defs) => JSON.stringify(defs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  const core = strip((await import(pathToFileURL(path.join(repoRoot, COPIES[0])).href)).TOOL_DEFINITIONS);
  for (const rel of COPIES.slice(1)) {
    assert.equal(strip((await import(pathToFileURL(path.join(repoRoot, rel)).href)).TOOL_DEFINITIONS), core, rel);
  }
});
