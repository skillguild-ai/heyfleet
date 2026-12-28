// The wake hold ends with any `inbox` call of the chat. Spec harness-plugins
// said until 2026-12-28: "After a wake, the Codex and the GitHub Copilot
// mailroom hold further wakes for that chat until it calls `inbox` or 15
// minutes have passed". Since the maintainer's rule of that day ("no reminder
// waits") the hold keeps no new wake back; what the inbox call still ends is
// the chat's row of wake state, and with it the retries: since the same day
// that row holds one record per wake, each with its own retry. The tools
// call `onInboxRead(store, chat)` once for each `inbox` call of a chat that
// holds a name, in that call's transaction: with no id, with an id that is
// read, and also when the call is refused for its id. A chat with no name
// calls nothing. The Codex and Copilot servers pass the callback that ends the
// hold; the last test goes through the real Copilot server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { B, NOW, DAY, notice } from './helpers/messages.js';
import { world, stateOf, KQ_HOME, KQ_REVIEW } from './helpers/read-report.js';
import { CHAT_1, CHAT_2, setIdentity } from '../plugins/copilot/helpers.js';
import { sendRecorder } from '../plugins/copilot/waker-helpers.js';
import { copilotWorld, holdOf, noticeState, loadWaker, withServers } from '../plugins/copilot/server-helpers.js';

const T = { timeout: 60_000 };
const REFUSED = 'refused: this chat has no message with that id';
const UNKNOWN = 'f'.repeat(32);

// kq/home and kq/review, with notices from B: `home` for kq/home, `review` for
// kq/review. Each onInboxRead call is recorded with whether it ran inside a
// transaction and on the store of the tools.
async function recorded(t, bodies = ['home', 'review']) {
  const w = await world(t, { friends: [B], holds: [[KQ_HOME, 'kq'], [KQ_REVIEW, 'kq', 'review']] });
  const made = bodies.map((body, i) =>
    notice({ n: i + 1, wake: true, created: NOW + i, expires: NOW + DAY, body, ...(body === 'review' ? { toChat: 'review' } : {}) }));
  assert.deepEqual((await w.receive(made)).map((r) => r.result), made.map(() => 'stored'), 'set-up');
  w.ids = Object.fromEntries(made.map((m, i) => [bodies[i], m.idHex]));
  w.calls = [];
  const tools = w.toolsWith({
    onInboxRead: (store, chat) => w.calls.push({ chat, sameStore: store === w.store, inTransaction: store.db.isTransaction }),
  });
  w.read = async (args, chat = KQ_HOME) => {
    const before = w.calls.length;
    const out = await tools.inbox(args, { chat });
    assert.equal(w.store.db.isTransaction, false, 'the call has ended its transaction');
    return { out, calls: w.calls.slice(before) };
  };
  return w;
}

const ONCE = (chat = KQ_HOME) => [{ chat, sameStore: true, inTransaction: true }];

test('onInboxRead: once for each inbox call with no id, with or without a message to give, in the transaction of that call', T, async (t) => {
  const w = await recorded(t);
  const one = await w.read({});
  assert.deepEqual(one.out.notices.map((n) => n.body), ['home'], 'set-up: the message is given');
  assert.deepEqual(one.calls, ONCE());
  const none = await w.read({});
  assert.deepEqual(none.out.notices, [], 'set-up: nothing more');
  assert.deepEqual(none.calls, ONCE(), 'also when nothing is unread');
  assert.deepEqual((await w.read({}, KQ_REVIEW)).calls, ONCE(KQ_REVIEW), 'with the chat that called');
  assert.equal(w.calls.length, 3, 'one call each');
});

test('onInboxRead: once for an inbox call with an id that is read, unread or read before', T, async (t) => {
  const w = await recorded(t);
  const first = await w.read({ id: w.ids.home });
  assert.deepEqual(first.out.notices.map((n) => n.body), ['home'], 'set-up: given by its id');
  assert.deepEqual(first.calls, ONCE());
  const again = await w.read({ id: w.ids.home });
  assert.deepEqual(again.out.notices.map((n) => n.body), ['home'], 'set-up: given again');
  assert.deepEqual(again.calls, ONCE());
});

test('onInboxRead: once for an inbox call refused for its id (unknown, another chat\'s, malformed), and nothing is read', T, async (t) => {
  const w = await recorded(t);
  const ids = [
    ['an unknown id', UNKNOWN],
    ['the id of another chat\'s message', w.ids.review],
    ['a malformed id', 'zz'],
  ];
  for (const [what, id] of ids) {
    const { out, calls } = await w.read({ id });
    assert.deepEqual([out.status, out.notices, out.text], ['refused', [], REFUSED], `set-up: ${what} is refused`);
    assert.deepEqual(calls, ONCE(), `${what}: onInboxRead once, in the call's transaction`);
  }
  assert.deepEqual([stateOf(w.store, w.ids.home), stateOf(w.store, w.ids.review)], ['unread', 'unread'], 'nothing was read');
});

test('onInboxRead: not called for a chat with no name, with or without an id', T, async (t) => {
  const w = await recorded(t);
  for (const chat of ['chat-nobody', '', undefined]) {
    for (const args of [{}, { id: w.ids.home }, { id: 'zz' }]) {
      const out = await w.toolsWith({ onInboxRead: (_store, c) => w.calls.push({ chat: c }) }).inbox(args, { chat });
      assert.equal(out.status, 'no-identity', `set-up: ${String(chat)} ${JSON.stringify(args)}`);
    }
  }
  assert.deepEqual(w.calls, [], 'never called');
  assert.equal(stateOf(w.store, w.ids.home), 'unread');
});

// Through the real Copilot server: a wake holds CHAT_1, and an inbox call
// that is refused for its id ends that hold, as any inbox call of the chat.
test('Copilot: an inbox call refused for its id (unknown or malformed) ends the wake hold of its chat only, and reads nothing', T, async (t) => {
  for (const [what, id] of [['an unknown id', UNKNOWN], ['a malformed id', 'zz']]) {
    await t.test(what, async (st) => {
      const w = copilotWorld(st, 'inbox-wake-hold-');
      const { wakeDue } = await loadWaker();
      await setIdentity(w.store, CHAT_1, 'kq');
      await setIdentity(w.store, CHAT_2, 'ops');
      const recorder = sendRecorder(true);
      const [kqNotice] = await w.seed([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'ops', wake: true }]);
      const woken = (await wakeDue(w.store, { lease: w.ctx.lease, send: recorder.send, log: () => {} })).map((x) => x.chat);
      assert.deepEqual(woken, [CHAT_1, CHAT_2], 'set-up: both woken');
      const opsHold = holdOf(w.store, CHAT_2);
      assert.ok(holdOf(w.store, CHAT_1) && opsHold, 'set-up: both held');
      await withServers(async (open) => {
        const { client, from, sent } = await open({ home: w.b.home, google: w.google });
        await client.initialize();
        assert.equal(await from(CHAT_1, 'inbox', { id }), REFUSED, 'set-up: refused');
        assert.equal(holdOf(w.store, CHAT_1), null, 'the hold of CHAT_1 ended with the call');
        assert.equal(holdOf(w.store, CHAT_2), opsHold, 'the other chat stays held');
        assert.equal(noticeState(w.store, kqNotice.id), 'unread', 'nothing was read');
        assert.deepEqual(sent, [], 'set-up: the server has no lease, so it sent nothing itself');
      });
    });
  }
});
