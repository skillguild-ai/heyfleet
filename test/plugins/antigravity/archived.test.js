// Tests for issue 70: the Antigravity waker must not wake a chat the owner
// archived. The app's ConversationService/GetConversation answers HTTP 200
// for an archived chat, with the conversation object itself as the body and
// `annotations.archived: true` (seen live on 2026-12-20). The same chat
// before archiving answered the same shape with no `annotations.archived`.
//
// Requirement: issue 70 ("Done when: a test ... through the waker's public
//   interface shows that a lookup answering 200 with annotations.archived:
//   true gives no send-message, records the failed check and releases the
//   claim, and the same lookup without the flag still wakes").
// Spec: specs/harness-plugins/spec.md "Antigravity plugin in the desktop app
//   only", Scenario "Closed chat" (no turn starts, the notice stays unread)
//   and Scenario "Idle chat, wake on"; design.md wake table, Antigravity row
//   and the "Normative rules for every row" (a chat lookup that says the chat
//   is gone releases the claim in the transaction that records the failure,
//   so the pair stays eligible for the next-turn hint).
//
// The seam: wakeDue with checkChat built by the real conversationChecker over
// a stub fetch. There are two stand-ins: the stub fetch answers the app's
// loopback GetConversation lookup, and sendRecorder records the send in place
// of `agentapi send-message`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readInbox, attemptCount } from '../../../core/notices.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import {
  loadWaker, loadPreInvocation,
  antigravityStore, setIdentity, preInvocationInput, hintEnvelope, unreadLine,
  sendRecorder,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const T = { timeout: 30_000 };
const LS = '127.0.0.1:4321';

function world(t) {
  const s = scratch(t, 'issue70-archived-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

// The conversation object as GetConversation answered it live on 2026-12-20
// (values made up, key shape as seen). `annotations` is passed whole so a
// case can leave `archived` out, set it true, or set it false.
function conversationBody(id, annotations, runState = 'RUN_STATE_IDLE') {
  return {
    id,
    metadata: {
      createTime: '2026-12-20T09:00:00Z',
      projectId: 'project-1',
      rootConversationId: id,
      tags: ['tag-1'],
    },
    annotations,
    state: {
      summary: 'a short summary',
      runState,
      updateTime: '2026-12-20T09:05:00Z',
    },
  };
}

const ARCHIVED = { title: 'acc23-x', archived: true };
const NOT_ARCHIVED = { title: 'acc23-x' };
const ARCHIVED_FALSE = { title: 'acc23-x', archived: false };

// A stub fetch for the app's loopback server. `bodyFor(conversationId)` gives
// the JSON body for HTTP 200. Records each conversationId it was asked for.
function stubFetch(bodyFor) {
  const asked = [];
  const fetch = async (url, init) => {
    assert.equal(url, `http://${LS}/product.v1.ConversationService/GetConversation`, 'set-up: GetConversation URL');
    const { conversationId } = JSON.parse(init.body);
    asked.push(conversationId);
    return new Response(JSON.stringify(bodyFor(conversationId)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { asked, fetch };
}

function checkerOver(conversationChecker, fetch) {
  return conversationChecker({ lsAddress: LS, csrfToken: 'tok-70', fetch, timeoutMs: 2000 });
}

const announcedFor = (store, chat) =>
  store.db.prepare('SELECT count(*) AS n FROM announced WHERE chat_id = ?').get(chat).n;

// ============================================================ conversationChecker alone

test('issue 70: conversationChecker gives gone for a 200 conversation with annotations.archived true', T, async () => {
  const { conversationChecker } = await loadWaker();
  for (const runState of ['RUN_STATE_IDLE', 'RUN_STATE_RUNNING']) {
    const { fetch, asked } = stubFetch((id) => conversationBody(id, ARCHIVED, runState));
    const res = await checkerOver(conversationChecker, fetch)('conv-archived');
    assert.deepEqual(asked, ['conv-archived']);
    assert.equal(res.status, 'gone', `archived chat with runState ${runState} must be gone, got ${JSON.stringify(res)}`);
  }
});

test('issue 70: conversationChecker gives gone for an archived chat in the wrapped { conversation } answer too', T, async () => {
  const { conversationChecker } = await loadWaker();
  const { fetch } = stubFetch((id) => ({ conversation: conversationBody(id, ARCHIVED) }));
  const res = await checkerOver(conversationChecker, fetch)('conv-archived');
  assert.equal(res.status, 'gone', `wrapped archived chat must be gone, got ${JSON.stringify(res)}`);
});

test('issue 70: conversationChecker still gives open, with its runState, when archived is absent or false', T, async () => {
  const { conversationChecker } = await loadWaker();
  for (const [label, annotations] of [['no archived key', NOT_ARCHIVED], ['archived: false', ARCHIVED_FALSE]]) {
    const { fetch } = stubFetch((id) => conversationBody(id, annotations));
    const res = await checkerOver(conversationChecker, fetch)('conv-open');
    assert.equal(res.status, 'open', `${label}: must be open, got ${JSON.stringify(res)}`);
    assert.equal(res.runState, 'RUN_STATE_IDLE', `${label}: runState passed through`);
  }
});

// ============================================================ wakeDue over the real checker

test('issue 70: wakeDue does not wake an archived chat: no send, gone result, one attempt, no claim, notice stays unread and hinted, no second lookup', T, async (t) => {
  const { wakeDue, conversationChecker, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-archived', 'kb');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'ARCHIVED-BODY-70' }]);

  const { fetch, asked } = stubFetch((id) => conversationBody(id, ARCHIVED));
  const checkChat = checkerOver(conversationChecker, fetch);
  const send = sendRecorder(true);
  const logged = [];

  const res1 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(send.calls, [], 'no send-message to an archived chat');
  assert.deepEqual(res1, [{ name: 'kb', chat: 'conv-archived', ok: false, gone: true }]);
  assert.deepEqual(asked, ['conv-archived'], 'the chat was looked up once');
  assert.equal(
    attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-archived', channel: CHANNEL }),
    1,
    'the failed check is recorded as one attempt on CHANNEL',
  );
  assert.equal(announcedFor(w.ctx.store, 'conv-archived'), 0, 'no claim held for the archived chat');
  assert.equal(logged.length, 1, 'logs one line');
  assert.ok(!logged[0].join(' ').includes('ARCHIVED-BODY-70'), 'no notice body in the log');

  // A second round neither looks the chat up again nor sends.
  const res2 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW + 1000,
    log: () => {},
  });
  assert.deepEqual(res2, []);
  assert.deepEqual(asked, ['conv-archived'], 'no second lookup of the archived chat');
  assert.deepEqual(send.calls, []);

  // The notice stays unread: the next-turn hint shows it and inbox returns it.
  assert.deepEqual(
    JSON.parse(preInvocationFor({
      input: preInvocationInput({ conversationId: 'conv-archived', invocationNum: 0 }),
      env: {},
      home: w.home,
      now: NOW + 2000,
    })),
    hintEnvelope(unreadLine(1, 'kb')),
  );
  assert.deepEqual(
    readInbox(w.ctx.store, { chat: 'conv-archived', now: NOW + 3000 }).map((x) => x.messageId),
    [made.id],
  );
});

for (const [label, annotations] of [['no archived key', NOT_ARCHIVED], ['annotations.archived false', ARCHIVED_FALSE]]) {
  test(`issue 70: wakeDue still wakes the chat when the same 200 lookup has ${label}`, T, async (t) => {
    const { wakeDue, conversationChecker } = await loadWaker();
    const w = world(t);
    w.take('conv-open', 'kb');
    const [made] = await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'OPEN-BODY-70' }]);

    const { fetch, asked } = stubFetch((id) => conversationBody(id, annotations));
    const send = sendRecorder(true);
    const res = await wakeDue(w.ctx.store, {
      lease: w.ctx.lease,
      checkChat: checkerOver(conversationChecker, fetch),
      sendMessage: send.sendMessage,
      now: NOW,
      log: () => {},
    });
    assert.deepEqual(res, [{ name: 'kb', chat: 'conv-open', ok: true }]);
    assert.deepEqual(asked, ['conv-open']);
    assert.equal(send.calls.length, 1, 'sendMessage called once');
    assert.equal(send.calls[0][0], 'conv-open');
    assert.ok(send.calls[0][1].startsWith(unreadLine(1, 'kb')), `fixed hint: ${send.calls[0][1]}`);
    assert.ok(!send.calls[0][1].includes('OPEN-BODY-70'), 'no notice body in the wake');
    // The woken notice is still unread for inbox.
    assert.deepEqual(readInbox(w.ctx.store, { chat: 'conv-open', now: NOW + 100 }).map((x) => x.messageId), [made.id]);
  });
}

test('issue 70: in one round an archived chat gets no wake while an unarchived control chat is woken', T, async (t) => {
  const { wakeDue, conversationChecker, CHANNEL } = await loadWaker();
  const w = world(t);
  w.take('conv-archived', 'kb');
  w.take('conv-control', 'qa');
  const [mKb, mQa] = await w.ctx.seed([
    { n: 1, toBot: 'kb', wake: true },
    { n: 2, toBot: 'qa', wake: true },
  ]);

  const { fetch, asked } = stubFetch((id) => conversationBody(id, id === 'conv-archived' ? ARCHIVED : NOT_ARCHIVED));
  const send = sendRecorder(true);
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: checkerOver(conversationChecker, fetch),
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  });
  assert.deepEqual([...res].sort((a, b) => a.chat.localeCompare(b.chat)), [
    { name: 'kb', chat: 'conv-archived', ok: false, gone: true },
    { name: 'qa', chat: 'conv-control', ok: true },
  ]);
  assert.deepEqual([...asked].sort(), ['conv-archived', 'conv-control']);
  assert.deepEqual(send.calls.map(([chat]) => chat), ['conv-control'], 'only the control chat is sent to');
  assert.equal(attemptCount(w.ctx.store, { messageId: mKb.id, chat: 'conv-archived', channel: CHANNEL }), 1);
  assert.equal(announcedFor(w.ctx.store, 'conv-archived'), 0, 'no claim held for the archived chat');
  assert.deepEqual(readInbox(w.ctx.store, { chat: 'conv-archived', now: NOW + 100 }).map((x) => x.messageId), [mKb.id]);
  assert.deepEqual(readInbox(w.ctx.store, { chat: 'conv-control', now: NOW + 100 }).map((x) => x.messageId), [mQa.id]);
});
