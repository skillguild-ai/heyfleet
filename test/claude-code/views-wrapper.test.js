// The Claude Code plugin's wrapper runToolServer passes the switches of the
// choice and of the panel's press on to the tool server (step 9 of the change
// hand-over-jobs-with-trust-per-friend).
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The panel of an app" (the press opens the chat
// by the app's own means, behind a switch per app); design.md of the change,
// decision 44 (Claude Code: the link claude://code/continue?session=<local id>,
// with the local id that the plugin records under claude-code/chat/<session_id>)
// and 69 (the tool server takes panelPress). The plugin starts no program: the
// held row carries the link, which Claude Code itself opens on a click.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setChat, writeClaudeChat } from '../../core/chats.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { plugin, makeHome, envOf, ON_ENV, certs, mcpStreams, mcpClient, within, QUIET_MAILROOM } from './helpers.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const LOCAL = 'local_ab12-cd';

test('runToolServer on: passes choice and panelPress on: the page-only tools are listed and the held row carries the link of its chat', T, async (t) => {
  const { runToolServer } = await plugin();
  const h = connectHome(t);
  await h.install('claude-code');
  h.withStore('claude-code', (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', now: Date.now() - 1000 }).status, 'set');
    writeClaudeChat(store, C1, { pid: 4242, local: LOCAL });
  });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await runToolServer({
    env: envOf(h.home, ON_ENV), home: h.home, input, output, choice: true, panelPress: true,
    pubsub: h.mail.client('cc-wrapper'), tokens: h.tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the tool server to close');
  });
  assert.equal(server.on, true);
  await client.initialize();
  const names = (await client.request('tools/list')).result.tools.map((x) => x.name);
  for (const name of ['panel_state', 'panel_change', 'show_choice', 'choice_state', 'choice_press']) assert.ok(names.includes(name), `${name}: ${names}`);
  const st = (await client.call('panel_state')).structuredContent;
  const row = st.mailboxes.find((r) => r.bot === 'kq' && r.name === 'home');
  assert.equal(row.chat, C1);
  assert.equal(row.press, true);
  assert.equal(row.link, `claude://code/continue?session=${LOCAL}`);
});

test('runToolServer off (not the desktop app): no tools, also with choice and panelPress given', T, async (t) => {
  const { runToolServer } = await plugin();
  const ctx = makeHome(t, { prefix: 'cc-wrapper-off-' });
  for (const variant of [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ORCA_AGENT_SESSION_ID: 'x' }]) {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 10_000 });
    const server = await runToolServer({
      env: envOf(ctx.home, variant), home: ctx.home, input, output, choice: true, panelPress: true, certs, mailroom: QUIET_MAILROOM,
    });
    try {
      assert.equal(server.on, false);
      await client.initialize();
      assert.deepEqual((await client.request('tools/list')).result.tools, [], JSON.stringify(variant));
    } finally {
      client.end();
      await within(server.closed, 10_000, 'the tool server to close');
    }
  }
});
