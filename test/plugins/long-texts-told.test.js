// Every agent is told how long texts work, 2026-12-24: a text has at most 7,500
// bytes in UTF-8, `inbox` gives one message at a time, and one text fits one
// answer with no parts. An agent knows only what the tools and the skill of its
// app say.
// Spec: message-delivery "One message at a time"; secure-messages "Plain, short
// text only".

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../core/helpers/procs.js';
import { MAX_ANSWER_BYTES, bytes, take } from '../core/helpers/answers.js';
import { makeHome, holdStore, startServer, whoamiAs, textAs } from '../claude-code/helpers.js';

const PLUGINS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const T = { timeout: 30_000 };

for (const plugin of PLUGINS) {
  test(`${plugin}: its tools name 7,500 bytes, and inbox takes an optional id and no part`, async () => {
    const { TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(repoRoot, 'plugins', plugin, 'core', 'tool-server.js')).href);
    const tool = (name) => TOOL_DEFINITIONS.find((d) => d.name === name);
    for (const text of [tool('send').description, tool('send').inputSchema.properties.body.description]) {
      assert.match(text, /\b7,500 bytes\b/, text);
      assert.doesNotMatch(text, /\b20,000\b/, text);
      assert.doesNotMatch(text, /\bat most 500\b/, text);
    }
    const inbox = tool('inbox');
    assert.doesNotMatch(inbox.description, /\bparts?\b/i, inbox.description);
    assert.doesNotMatch(inbox.description, /\b20,000\b/, inbox.description);
    const { properties, required = [] } = inbox.inputSchema;
    assert.deepEqual(Object.keys(properties).sort(), ['id', 'yes']);
    assert.equal(properties.id?.type, 'string');
    assert.equal(properties.yes?.type, 'string');
    assert.ok(properties.id.description && !/\bparts?\b/i.test(properties.id.description), properties.id.description);
    assert.ok(!required.includes('id') && !required.includes('yes'), 'id and yes are optional');
  });

  test(`${plugin}: its skill names 7,500 bytes, omits parts, and keeps the one-message-at-a-time rule`, () => {
    const file = `plugins/${plugin}/skills/heyfleet/SKILL.md`;
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8').replace(/\s+/g, ' ');
    assert.match(text, /\b7,500 bytes\b/, `${file}: the limit`);
    assert.doesNotMatch(text, /\b20,000\b/, `${file}: no old 20,000 limit`);
    // 500 may still be named, but only as what an older version takes.
    for (const sentence of text.split(/(?<=[.:]) /)) {
      if (/\b500 characters\b/.test(sentence)) assert.match(sentence, /\b(older|version)\b/i, `${file}: ${sentence}`);
    }
    assert.match(text, /\bagain\b[^.]*\b(until|as long as|while)\b|\buntil\b[^.]*\bagain\b/i, `${file}: call inbox again until nothing waits`);
    assert.match(text, /\bone (call )?at a time\b/i, `${file}: one call at a time`);
    assert.doesNotMatch(text, /\ball (of )?(the |its )?parts\b/i, `${file}: no parts`);
    assert.doesNotMatch(text, /\bin parts\b/i, `${file}: no parts`);
    assert.doesNotMatch(text, /`part`/, `${file}: no part parameter`);
  });
}

test('through the tool server and the hook, as a chat calls it: a 7,500-byte Chinese text comes whole in one answer under 10,240 bytes, and again by id', T, async (t) => {
  const ctx = makeHome(t, { prefix: 'long-told-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  await whoamiAs(ctx, srv, 'chat-1', 'kb');
  const body = '字'.repeat(2500); // 7,500 UTF-8 bytes
  const id = await db.put({ wake: true, body });

  const answer = await textAs(ctx, srv, 'chat-1', 'inbox', {});
  assert.ok(bytes(answer) < MAX_ANSWER_BYTES, `${bytes(answer)} bytes`);
  const { first, text } = take(answer);
  assert.ok(first.startsWith(`[heyfleet notice — job ${id}, from `), first);
  assert.doesNotMatch(first, /\bpart\b/i, first);
  assert.equal(text, body);

  const empty = await textAs(ctx, srv, 'chat-1', 'inbox', {});
  assert.ok(empty.startsWith('[heyfleet report — open jobs]') && empty.includes(id), empty);

  const again = await textAs(ctx, srv, 'chat-1', 'inbox', { id });
  assert.equal(take(again).text, body);
  await srv.end();
});
