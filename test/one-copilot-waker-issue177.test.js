// Tests that there is one waker for Copilot, not two copies of it, and that the Orca plugin
// asks for no new access. They read the source files; nothing runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PLUGINS = fs.readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

// The .js and .mjs files of core/, plugins/ and scripts/, without the copies of
// core/ that the build writes into each plugin.
function sources() {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!/^plugins\/[^/]+\/core$/.test(next) && entry.name !== 'node_modules') walk(next);
      } else if (/\.m?js$/.test(entry.name)) out.push(next);
    }
  };
  for (const top of ['core', 'plugins', 'scripts']) walk(top);
  return out;
}
const holding = (pattern) => sources().filter((rel) => pattern.test(read(rel)));

test('the waker of Copilot is one file, core/copilot-waker.js: plugins/copilot/scripts/waker.js is gone, and no other source keeps Copilot\'s wake holds or sends to its chats', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'plugins', 'copilot', 'scripts', 'waker.js')), false);
  assert.deepEqual(holding(/copilot-wake-chat:/), ['core/copilot-waker.js'], 'the key of the wake records (the hold until 2026-12-28)');
  assert.deepEqual(holding(/['"]session['"]\s*,\s*['"]send['"]/), ['core/copilot-waker.js'], 'the app\'s session send');
  assert.deepEqual(holding(/function copilotSend\b/), ['core/copilot-waker.js']);
});

test('the app\'s path and the question whether it runs are one file too, core/copilot-app.js', () => {
  assert.deepEqual(holding(/['"`]\/Applications\/GitHub Copilot\.app\/Contents\/MacOS\/github['"`]\s*;/), ['core/copilot-app.js']);
  assert.deepEqual(holding(/function copilotReady\b/), ['core/copilot-app.js']);
});

test('every plugin carries the build\'s copy of both files', () => {
  for (const file of ['copilot-waker.js', 'copilot-app.js']) {
    for (const plugin of PLUGINS) assert.equal(read(`plugins/${plugin}/core/${file}`), read(`core/${file}`), `plugins/${plugin}/core/${file}: run npm run build`);
  }
});

test('orca-plugin.json asks for exactly workspace:read and terminal:send', () => {
  assert.deepEqual(JSON.parse(read('plugins/orca/orca-plugin.json')).capabilities, [{ kind: 'workspace:read' }, { kind: 'terminal:send' }]);
});
