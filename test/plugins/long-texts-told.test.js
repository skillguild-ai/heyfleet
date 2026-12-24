// Every agent is told how long texts work, 2026-12-24: a text has at most 20,000
// characters, `inbox` gives one message at a time, and a long one comes in parts.
// An agent knows only what the tools and the skill of its app say.
// Spec: message-delivery "One message at a time, long ones in parts"; secure-messages
// "Plain, short text only".

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../core/helpers/procs.js';
import { split, assertPartLine } from '../core/helpers/answers.js';
import { makeHome, holdStore, startServer, whoamiAs, textAs, callAs, textOf } from '../claude-code/helpers.js';

const PLUGINS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const T = { timeout: 30_000 };

for (const plugin of PLUGINS) {
  test(`${plugin}: its tools name the new limit, and inbox takes an id and a part`, async () => {
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, 'plugins', plugin, 'core', 'tool-server.js')).href);
    const tool = (name) => TOOL_DEFINITIONS.find((d) => d.name === name);
    for (const text of [tool('send').description, tool('send').inputSchema.properties.body.description]) {
      assert.match(text, /\b20,000 characters\b/, text);
      assert.doesNotMatch(text, /\bat most 500\b/, text);
    }
    const { properties, required = [] } = tool('inbox').inputSchema;
    assert.deepEqual([properties.id?.type, properties.part?.type], ['string', 'integer']);
    assert.ok(properties.id.description && properties.part.description, 'each says what it is');
    assert.ok(!required.includes('id') && !required.includes('part'), 'neither is needed');
  });

  test(`${plugin}: its skill names the new limit, and says to read one message at a time and all the parts`, () => {
    const file = `plugins/${plugin}/skills/heyfleet/SKILL.md`;
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8').replace(/\s+/g, ' ');
    assert.match(text, /\b20,000 characters\b/, `${file}: the limit`);
    // 500 may still be named, but only as what an older version takes.
    for (const sentence of text.split(/(?<=[.:]) /)) {
      if (/\b500 characters\b/.test(sentence)) assert.match(sentence, /\b(older|version)\b/i, `${file}: ${sentence}`);
    }
    assert.match(text, /\bagain\b[^.]*\b(until|as long as|while)\b|\buntil\b[^.]*\bagain\b/i, `${file}: call inbox again until nothing waits`);
    assert.match(text, /\bone (call )?at a time\b/i, `${file}: one call at a time`);
    assert.match(text, /\ball (of )?(the |its )?parts\b/i, `${file}: read all the parts`);
  });
}

test('through the tool server and the hook, as a chat calls it: the text part by part, and a part that is not there', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'long-told-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const body = '字'.repeat(5001); // 15,003 bytes: three parts
  const id = await db.put({ wake: true, body });
  const texts = [];
  for (const part of [1, 2, 3]) {
    const { head, text } = split(await textAs(ctx, srv, 'chat-1', 'inbox', part === 1 ? {} : { id, part }));
    assert.ok(head[0].startsWith(`[heyfleet notice — id ${id}, part ${part} of 3, from `), head[0]);
    assertPartLine(head[2], { part, parts: 3, id });
    texts.push(text);
  }
  assert.equal(texts.join(''), body);
  const none = textOf(await callAs(ctx, srv, 'chat-1', 'inbox', { id, part: 4 }));
  assert.ok(!none.includes('字'), none);
  await srv.end();
});
