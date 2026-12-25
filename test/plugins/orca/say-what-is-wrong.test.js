// Tests that the tool server of the Orca bots sends no chat to a step that
// cannot work for it (plugins/orca/bin/server.js startOrcaToolServer).
//
// Written by another author than the code, from the requirement ("An answer
// fits the chat that asked"):
//   - a worker of an Orca bot is temporary: whoami, send without reply_to and
//     inbox say so and name from and reply_to, and none names whoami as a step
//     or says that nobody knows which chat calls;
//   - the description of whoami asks for the chat name that Orca needs, and
//     does not offer the one that is refused.
// Orca's command is a stand-in (helpers fakeOrca).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { listUnread } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import {
  KQ_ID, HOME_S, OWN_S, WORKER_S,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca, orcaStore, holdHome, noticeRows, within,
} from './helpers.js';

const T = { timeout: 60_000 };
const ADDRESS = 'owner/mac-a/orca';
const B_KQ = 'owner/mac-b/codex/kq-b';
const textOf = (result) => result.content.map((c) => c.text).join('');
const chatRows = (store) => store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => ({ ...r }));

// A home set up for orca, with the bot kq and one unread notice for kq/home.
async function world(t) {
  const s = scratch(t, 'wrong-orca-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'for kq home' }], { now: base + 1000 });
  ctx.lease.release();
  const chats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
  const { orca } = fakeOrca({
    ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), workerChat(WORKER_S)])]),
    chats: { [KQ_ID]: chats, kq: chats },
  });
  const serve = async (id) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const env = { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id };
    const server = await startOrcaToolServer({ home, env, orca, input, output, submitTimeoutMs: 300 });
    t.after(async () => {
      client.end();
      await within(server.closed, 10_000, 'the tool server to close');
    });
    await client.initialize();
    return client;
  };
  return { store: ctx.store, serve };
}

// It says what a worker is and how it sends, and names no step that fails.
function assertWorkerAnswer(text, what) {
  assert.match(text, /\bworker\b/i, `${what}: says that it is a worker: ${text}`);
  assert.match(text, /\btemporary\b/i, `${what}: says that it is temporary: ${text}`);
  assert.match(text, /\bfrom\b/, `${what}: names from: ${text}`);
  assert.match(text, /\breply_to\b/, `${what}: names reply_to: ${text}`);
  assert.doesNotMatch(text, /\b(with|call|use|run) whoami\b/i, `${what}: whoami is no step for it: ${text}`);
  // "cannot set a name" is true and may stand there; "set a name" may not.
  assert.doesNotMatch(text, /(?<!\b(cannot|can't|not|never) )\bset (a|this chat's|the chat's) name\b|\bgive only name\b/i, `${what}: it can set no name: ${text}`);
  assert.doesNotMatch(text, /did not say/i, `${what}: who calls is known: ${text}`);
}

test('a worker: whoami with or without a name, send without reply_to, and inbox each say that a worker is temporary', T, async (t) => {
  const w = await world(t);
  const worker = await w.serve(WORKER_S);
  const before = chatRows(w.store);
  for (const [tool, args, isError] of [
    ['whoami', {}, false],
    ['whoami', { name: 'kq' }, true],
    ['whoami', { bot: 'kq' }, true],
    ['whoami', { name: 'kq', chat: 'review' }, true],
    ['whoami', { name: 'other' }, true],
    ['whoami', { name: 'kq', bot: 'other' }, true],
    ['whoami', { name: 'Not A Name' }, true],
    ['send', { to: B_KQ, body: 'done' }, true],
    ['send', { from: 'kq', to: B_KQ, body: 'done' }, true],
    ['inbox', {}, false],
  ]) {
    await t.test(`${tool} ${JSON.stringify(args)}`, async () => {
      const answer = await worker.call(tool, args);
      assertWorkerAnswer(textOf(answer), tool);
      if (tool !== 'send') assert.match(textOf(answer), /no identity/i, textOf(answer));
      assert.equal(answer.isError === true, isError, `isError: ${textOf(answer)}`);
    });
  }
  assert.deepEqual(chatRows(w.store), before, 'no name set or moved');
  assert.deepEqual(noticeRows(w.store), [], 'nothing to send');
  assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'the notice of the Home Chat is still unread');
});

// What the answers tell a worker to do works.
test('a worker that gives from and reply_to can send', T, async (t) => {
  const w = await world(t);
  const worker = await w.serve(WORKER_S);
  const sent = await worker.call('send', { from: 'kq', reply_to: `${ADDRESS}/kq/home`, to: B_KQ, body: 'done' });
  assert.notEqual(sent.isError, true, textOf(sent));
  const rows = noticeRows(w.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.fromBot, 'kq');
  assert.equal(rows[0].payload.replyTo, `${ADDRESS}/kq/home`);
});

// Since 2026-12-23 no answer offers a name: a chat that reads of it takes one
// that its user has not asked for.
test('the bot\'s own chats get no word of a worker, nor of a way to take a name', T, async (t) => {
  const w = await world(t);
  const own = await w.serve(OWN_S);
  for (const [tool, args] of [['whoami', {}], ['inbox', {}], ['send', { from: 'kq', to: B_KQ, body: 'done' }]]) {
    const text = textOf(await own.call(tool, args));
    assert.doesNotMatch(text, /\bworker\b/i, text);
    assert.match(text, /\bno name\b/, text);
    assert.doesNotMatch(text, /whoami|\bset (a|this chat's) name\b/i, text);
  }
  const named = await own.call('whoami', { name: 'kq', chat: 'review' });
  assert.notEqual(named.isError, true, textOf(named));
  assert.ok(textOf(named).includes(`${ADDRESS}/kq/review`), textOf(named));
});

test('the description of whoami says what Orca accepts, and does not offer home as the default', T, async (t) => {
  const w = await world(t);
  for (const id of [HOME_S, OWN_S, WORKER_S]) {
    const client = await w.serve(id);
    const { tools } = (await client.request('tools/list')).result;
    const whoami = tools.find((tool) => tool.name === 'whoami');
    const all = [whoami.description, ...Object.values(whoami.inputSchema.properties).map((p) => p.description)].join('\n');
    assert.doesNotMatch(all, /\bdefault[^.;\n]{0,30}\bhome\b(?! chat)|\bhome\b(?! chat)[^.;\n]{0,30}\bdefault/i, `home is refused outside the Home Chat: ${all}`);
    assert.match(whoami.description, /\bOrca bot\b/, `the name is the chat's own Orca bot: ${whoami.description}`);
    assert.match(whoami.description, /\bHome Chat\b/, whoami.description);
    assert.match(whoami.description, /\bchat name\b/i, `another chat needs a chat name: ${whoami.description}`);
    assert.match(whoami.description, /\b(other than|not|except|never)\b[^.;\n]{0,25}\bhome\b(?! chat)/, `one that is not home: ${whoami.description}`);
    assert.match(whoami.description, /\bworker\b/i, `a worker sets none: ${whoami.description}`);
    assert.deepEqual(Object.keys(whoami.inputSchema.properties).sort(), ['bot', 'chat', 'name'], 'the same fields');
  }
});
