// Tests of a Google login that ran out, the user's side:
// core/tools.js says in `send` and `inbox` that the Google login
// failed while the store's key is there.
//
// Requirement: spec message-delivery "A Google login that ran out is shown"
//   (scenarios "Login ran out overnight", "Login works again" and "Another
//   process runs the mailroom").
//
// The tools run on a store with no mailroom in this process. The key is written
// and removed through a second connection to the same file, as the mailroom of
// another process does it.

process.env.TZ = 'UTC'; // the inbox wrapper prints the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { listUnread } from '../../core/notices.js';
import { receiveBatch } from '../../core/receive.js';
import { waitFor } from './helpers/procs.js';
import { inboxAll } from './helpers/read-all.js';
import { A, B, C, NOW, ACCOUNT_A, SUBSCRIPTION, certs, notice, setup, otherConnection, fakePubSub } from './helpers/messages.js';
import { befriendOn, codeOf, fakeHolder, notices as noticeRows } from './helpers/peers.js';
import { PROBLEM, writeKey, removeKey } from './helpers/login-issue173.js';

const T = { timeout: 30_000 };
const ADDRESS = 'owner/mac-a/claude-code';
const CHAT = '0b7f9a52-6c1e-4d0b-8f3e-000000000173';
const SEND = { from: 'kb-a', reply_to: `${ADDRESS}/kb-a`, to: 'owner/mac-b/codex/kb', body: 'tests pass, see PR #4' };
const PUBLISHED = (row) => ({ status: 'published', messageId: row.payload.messageId });

function home(t, { answer = PUBLISHED, address = ADDRESS, ...over } = {}) {
  const ctx = setup(t, { prefix: 'issue173-tools-', acquire: false });
  befriendOn(ctx.store, A, B);
  const other = otherConnection(ctx.s, ctx.file);
  const holder = answer && fakeHolder(ctx.s, ctx.store, async (row) => (row.kind === 'notice' ? answer(row) : { status: 'closed' }));
  const tools = createTools({
    store: ctx.store, identity: A, address, account: ACCOUNT_A, submitTimeoutMs: 5000, pollMs: 10, clock: () => NOW, ...over,
  });
  return { ...ctx, holder, tools, fail: () => writeKey(other), works: () => removeKey(other) };
}

// An answer with the random message id taken out, so two sends compare.
const plain = (out) => JSON.parse(JSON.stringify(out).replaceAll(/\b[0-9a-f]{32}\b/g, '<id>'));

const RESULTS = {
  published: [{}, SEND],
  'not-sent': [{ answer: () => ({ status: 'not-sent', reason: 'could not get a Google token' }) }, SEND],
  unknown: [{ answer: () => ({ status: 'unknown', reason: 'no answer from Google in time' }) }, SEND],
  'unknown, no mailroom runs at all': [{ answer: null, submitTimeoutMs: 100 }, SEND],
  'not-sent, refused before it is queued: no friend there': [{}, { ...SEND, to: 'owner/mac-z/codex/kb' }],
  'not-sent, refused before it is queued: a chat with no name and no reply_to': [{}, { ...SEND, reply_to: undefined }],
  'not-sent, a retry of an unknown id': [{}, { retry: 'ab'.repeat(16) }],
  'not-sent, config.json is damaged': [{ checkConfig: () => { throw new Error('config.json could not be read'); } }, SEND],
};

for (const [what, [options, args]] of Object.entries(RESULTS)) {
  test(`send (${what}): while the login counts as failed the sentence stands on a last line of its own, and nothing else changes`, T, async (t) => {
    const w = home(t, options);
    const usual = plain(await w.tools.send(args));
    assert.equal(usual.status, what.split(',')[0]);
    assert.ok(!usual.text.includes('gcloud'), usual.text);
    w.fail();
    const failed = plain(await w.tools.send(args));
    assert.deepEqual(failed, { ...usual, text: `${usual.text}\n${PROBLEM}` });
    w.works();
    assert.deepEqual(plain(await w.tools.send(args)), usual, 'as before once the login works');
  });
}

test('send with retry, and a send during which the login fails, say it too', T, async (t) => {
  const w = home(t, {
    answer: (row) => {
      if (row.payload.body === 'fails meanwhile') w.fail();
      return PUBLISHED(row);
    },
  });
  const first = await w.tools.send({ ...SEND, body: 'fails meanwhile' });
  assert.equal(first.status, 'published');
  assert.ok(first.text.endsWith(`\nid: ${first.messageId}\n${PROBLEM}`), first.text);
  const again = await w.tools.send({ retry: first.messageId });
  assert.deepEqual(again, first);
  assert.equal(noticeRows(w.store).length, 1, 'not sent twice');
});

test('inbox with notices: in each answer the sentence first, an empty line, then the notice as ever; they are read', T, async (t) => {
  // Twice the same two notices: read while the login works, and while it fails.
  const answers = async (failing) => {
    const w = home(t);
    setChat(w.store, { chat: CHAT, bot: 'kb', now: NOW });
    w.holder.stop();
    assert.equal(w.lease.tryAcquire(), true);
    const batch = [1, 2].map((n) => notice({ n, body: `build ${n} is green` }).pulled);
    await receiveBatch({ lease: w.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now: NOW, certs });
    if (failing) w.fail();
    const out = await inboxAll(w.tools, { chat: CHAT });
    assert.deepEqual(listUnread(w.store, { chat: CHAT, now: NOW }), []);
    return out;
  };
  const usual = await answers(false);
  assert.ok(usual.texts.every((text) => text.startsWith('[heyfleet notice — ')), 'set-up: as ever');
  const out = await answers(true);
  assert.deepEqual(out.notices.map((n) => n.body), ['build 1 is green', 'build 2 is green']);
  assert.deepEqual(out.texts, usual.texts.map((text) => `${PROBLEM}\n\n${text}`));
  assert.ok(!JSON.stringify(out.notices).includes('gcloud'), 'the notices themselves are untouched');
});

test('inbox without notices, from a chat with no identity, and from no known chat: the sentence, an empty line, the usual text', T, async (t) => {
  for (const [address, chat, named] of [
    [ADDRESS, CHAT, true],
    [ADDRESS, CHAT, false],
    [ADDRESS, null, false],
    ['owner/mac-a/codex', null, false], // Codex adds its note on hooks
  ]) {
    const w = home(t, { address });
    if (named) setChat(w.store, { chat, bot: 'kb', now: NOW });
    const usual = await w.tools.inbox({}, { chat });
    assert.equal(usual.status, named ? 'ok' : 'no-identity');
    w.fail();
    assert.deepEqual(await w.tools.inbox({}, { chat }), { ...usual, text: `${PROBLEM}\n\n${usual.text}` });
    w.works();
    assert.deepEqual(await w.tools.inbox({}, { chat }), usual, 'as before once the login works');
  }
});

test('whoami and friends stay as they are while the login counts as failed', T, async (t) => {
  const w = home(t);
  setChat(w.store, { chat: CHAT, bot: 'kb', now: NOW });
  const ask = async () => [
    await w.tools.whoami({}, { chat: CHAT }),
    await w.tools.whoami({ name: 'kb' }, { chat: CHAT }),
    await w.tools.whoami({ name: 'qa' }, { chat: CHAT }),
    await w.tools.whoami({}, { chat: null }),
    await w.tools.friends({}),
    await w.tools.friends({ action: 'add', code: codeOf(B) }),
    await w.tools.friends({ action: 'remove', code: codeOf(C) }),
    await w.tools.friends({ action: 'add', code: 'short' }),
  ];
  const usual = await ask();
  w.fail();
  assert.deepEqual(await ask(), usual);
  assert.ok(!JSON.stringify(usual).includes('gcloud'));
  // The key was really there meanwhile.
  await waitFor(() => w.store.getState('login-failed') !== null, { what: 'the key' });
});
