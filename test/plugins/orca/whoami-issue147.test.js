// Tests of whoami with a name in Orca, from a caller that
// has no identity: plugins/orca/bin/server.js startOrcaToolServer.
//
// Requirement: for a chat that
//   cannot be told, the answer of the other four plugins; for a worker of a bot, a
//   refusal. send and inbox keep their answers.
// Spec: openspec/specs/harness-plugins/spec.md "The same tools everywhere", and "Orca
//   plugin is Orca's mailroom" (scenario "Worker of an Orca bot").
//
// The answer of the other four is taken from core/tool-server.js, called with
// no ticket (what a harness that did not say which chat calls gives), over a
// home with the same identity and address. The orca CLI is a stand-in.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { startToolServer } from '../../../core/tool-server.js';
import { idText } from '../../../core/friends.js';
import { listUnread } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  A, KQ_ID, HOME_S, OWN_S, WORKER_S, PROJECT_S, UNKNOWN_S, FAST, TOKENS,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, workerChat, fakeOrca, orcaStore, holdHome, noticeRows,
} from './helpers.js';

const T = { timeout: 60_000 };
const B_KQ = 'owner/mac-b/codex/kq-b';
const textOf = (result) => result.content.map((c) => c.text).join('');
const chatEnv = (id) => ({ PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: id });
const chatRows = (store) => store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => ({ ...r }));
const HOME_ROW = [{ chat_id: 'orca-home:kq', bot: 'kq', name: 'home' }];

// A home set up for orca, with the bot kq and one unread notice for kq/home.
async function world(t, { s = scratch(t, 'issue147-whoami-'), subdir = 'home' } = {}) {
  const home = path.join(s.dir, subdir);
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'for kq home' }], { now: base + 1000 });
  ctx.lease.release();
  const serve = async (start) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const server = await start({ home, input, output, submitTimeoutMs: 300 });
    s.onCleanup(async () => {
      client.end();
      await server.closed;
    });
    await client.initialize();
    return client;
  };
  const chats = chatsOf('kq', [{ id: HOME_S, home: true }, { id: OWN_S, home: false }]);
  const { orca } = fakeOrca({
    ps: psOf([
      botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S), workerChat(WORKER_S)]),
      { path: path.join(s.dir, `${subdir}-app`), botHome: false, bot: null, agents: [ownChat(PROJECT_S)] },
    ]),
    chats: { [KQ_ID]: chats, kq: chats },
  });
  return {
    store: ctx.store,
    inOrca: (env, seam = orca) => serve((options) => startOrcaToolServer({ ...options, env, orca: seam })),
    // The tool server that the other four plugins use; no call has a ticket.
    inCore: () => {
      const google = fakeGoogle();
      google.addSubscription(`inbox-${idText(A.id)}`);
      google.addSubscription(`dir-${idText(A.id)}`);
      return serve((options) => startToolServer({ ...options, harness: 'orca', pubsub: google.client('core'), tokens: TOKENS, certs, mailroom: { ...FAST, onError: () => {} } }));
    },
  };
}

const NAMED = [{ name: 'kq' }, { name: 'kq', chat: 'review' }, { bot: 'kq' }, { name: 'nobody', chat: 'home' }];

const CANNOT_BE_TOLD = [
  ['no ORCA_AGENT_SESSION_ID', { PATH: '/usr/bin:/bin' }],
  ['a chat id that Orca does not show', chatEnv(UNKNOWN_S)],
  ['a chat outside every bot home', chatEnv(PROJECT_S)],
  ['an orca that fails', chatEnv(HOME_S), async () => { throw new Error('orca: not running'); }],
];

for (const [what, env, seam] of CANNOT_BE_TOLD) {
  test(`whoami with a name from a caller that cannot be told (${what}): the whole answer of the other four, no error, and no row`, T, async (t) => {
    const s = scratch(t, 'issue147-whoami-');
    const other = await (await world(t, { s, subdir: 'core' })).inCore();
    const w = await world(t, { s, subdir: 'orca' });
    const chat = await w.inOrca(env, seam);
    for (const args of NAMED) {
      const expected = await other.call('whoami', args);
      assert.notEqual(expected.isError, true, `set-up: the other four give no error for ${JSON.stringify(args)}`);
      assert.match(textOf(expected), /no identity/i, 'set-up: they say that the chat has none');
      const answer = await chat.call('whoami', args);
      assert.notEqual(answer.isError, true, `no error for ${JSON.stringify(args)}: ${textOf(answer)}`);
      assert.deepEqual(answer, expected, `the same answer for ${JSON.stringify(args)}`);
    }
    assert.deepEqual(chatRows(w.store), HOME_ROW, 'no row set or moved');
  });
}

test('the other calls of a caller that cannot be told stay as they are: whoami with no name, inbox, and send without reply_to', T, async (t) => {
  const s = scratch(t, 'issue147-whoami-');
  const other = await (await world(t, { s, subdir: 'core' })).inCore();
  const w = await world(t, { s, subdir: 'orca' });
  const chat = await w.inOrca(chatEnv(UNKNOWN_S));
  for (const [tool, args, isError] of [
    ['whoami', {}, false],
    ['inbox', {}, false],
    ['send', { to: B_KQ, body: 'done' }, true],
    ['send', { from: 'kq', to: B_KQ, body: 'done' }, true],
  ]) {
    const answer = await chat.call(tool, args);
    assert.equal(answer.isError === true, isError, `${tool} ${JSON.stringify(args)}: ${textOf(answer)}`);
    assert.deepEqual(answer, await other.call(tool, args), `${tool} ${JSON.stringify(args)}: as in the other four`);
  }
  assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'the notice of the Home Chat is still unread');
  assert.deepEqual(noticeRows(w.store), [], 'nothing to send');
});

test('whoami with a name from a worker of the bot stays a refusal: an error that says it has no identity, and no row', T, async (t) => {
  const w = await world(t);
  const worker = await w.inOrca(chatEnv(WORKER_S));
  for (const args of NAMED) {
    const answer = await worker.call('whoami', args);
    assert.equal(answer.isError, true, `an error for ${JSON.stringify(args)}: ${textOf(answer)}`);
    assert.match(textOf(answer), /no identity/i);
  }
  assert.deepEqual(chatRows(w.store), HOME_ROW, 'no row set or moved');
  assert.match(await worker.text('inbox', {}), /no identity/i);
  assert.equal(listUnread(w.store, { chat: 'orca-home:kq' }).length, 1, 'the notice of the Home Chat is still unread');
});
