// Tests of the change of hands: only one mailroom works for Copilot at any
// moment: the lease that exists decides, as between two loaded chats.
// When a Copilot chat loads, or the last one unloads, no notice is lost and
// none is announced twice.
//
// Here the Orca plugin's Copilot child (startCopilotMailroom) and a chat's tool
// server (startCopilotToolServer) work on one home, with a real store, their
// own `send` recorders and Google in memory. The announcements of a notice are
// the wakes of both and the hint of the chat's sessionStart hook. No program
// can start in this process: the spawn guard of ../copilot/server-helpers.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allow } from '../../../core/allow.js';
import { idText } from '../../../core/friends.js';
import { attemptCount } from '../../../core/notices.js';
import { clearWake } from '../../../core/copilot-waker.js';
import { waitFor, sleep } from '../../core/helpers/procs.js';
import { B, certs } from '../../core/helpers/messages.js';
import { CHAT_1, CHAT_2, appAncestry, loadSessionStart, lookups, sessionStartInput, setIdentity } from '../copilot/helpers.js';
import { sendRecorder } from '../copilot/waker-helpers.js';
import { STEADY, copilotWorld, holdOf, leaseHolder, noticeState, withServers } from '../copilot/server-helpers.js';
import { FAST, TOKENS, pluginDir, within } from './helpers.js';
import { publish, storedCount, wakeLine } from './copilot-helpers.js';

const T = { timeout: 60_000 };
const LONG = 20_000;
const B_ADDRESS = 'owner/mac-b/codex/kb-b'; // the friend B of a seeded store
const load = () => import(pathToFileURL(path.join(pluginDir, 'bin', 'copilot.js')).href);

// CHAT_1 is kb, CHAT_2 is ops; the lease is free.
async function world(t) {
  const w = copilotWorld(t, 'issue177-hand-');
  await setIdentity(w.store, CHAT_1, 'kb');
  await setIdentity(w.store, CHAT_2, 'ops');
  w.ctx.lease.release();
  const { startCopilotMailroom } = await load();
  const { sessionStartFor } = await loadSessionStart();
  return {
    ...w,
    home: w.b.home,
    async child(options = {}) {
      const recorder = sendRecorder(true);
      const pubsub = w.google.client('child');
      const child = await startCopilotMailroom({
        home: w.b.home, pubsub, tokens: TOKENS, certs, send: recorder.send, ready: async () => true, wakeEveryMs: 20,
        log: () => {}, mailroom: STEADY, ...options,
      });
      t.after(() => within(child.stop(), 10_000, 'the child\'s stop()').catch(() => {}));
      return { mailroom: child.mailroom, stop: () => child.stop(), sent: recorder.calls, pubsub };
    },
    publish: (list) => publish(w.google, list, w.b.identity),
    // What the chat is told when it starts or resumes: '{}' is nothing.
    sessionStart: (chat) => sessionStartFor({ input: sessionStartInput({ sessionId: chat }), env: {}, home: w.b.home, ...lookups(appAncestry()) }),
    attempts: (id, chat) => attemptCount(w.store, { messageId: id, chat, channel: 'send' }),
    stored: (ids) => waitFor(() => ids.every((id) => noticeState(w.store, id) !== undefined), { timeoutMs: LONG, what: 'the notices in the store' }),
  };
}

const becomes = (mailroom, state, what) => waitFor(() => mailroom.state === state, { timeoutMs: LONG, what });
const pulls = (pubsub) => pubsub.calls.filter((c) => c.op === 'pull').length;

test('the child holds the lease and a chat loads: one mailroom; a notice is stored once, woken once, not hinted again at the chat\'s start; the chat reads it, and its send is published by the child', T, async (t) => {
  const w = await world(t);
  // 2026-12-25: allow B in advance so reading the job does not queue a second (waiting) notice beside the chat's explicit send.
  allow(w.store, { from: idText(B.id), name: '', now: Date.now() - 60_000 });
  const child = await w.child();
  await becomes(child.mailroom, 'active', 'the child to take the lease');
  const holder = leaseHolder(w.store);
  await withServers(async (open) => {
    const chat = await open({ home: w.home, google: w.google, label: 'chat' });
    assert.equal(chat.server.mailroom.state, 'standby');
    const [id] = await w.publish([{ n: 1, toBot: 'kb', wake: true, body: 'the build is green' }]);
    await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake' });
    assert.equal(await w.sessionStart(CHAT_1), '{}', 'the wake announced it: no hint beside it');
    await sleep(200); // an absence: about ten rounds of both wakers
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kb', 1)]]);
    assert.deepEqual(chat.sent, [], 'the chat\'s own waker sends nothing');
    assert.equal(storedCount(w.store, id), 1);
    assert.equal(pulls(chat.pubsub), 0, 'the chat\'s server does not ask Google');

    const inbox = await chat.from(CHAT_1, 'inbox', {});
    assert.ok(inbox.includes('the build is green'), inbox);
    assert.equal(noticeState(w.store, id), 'read');

    const answer = await chat.from(CHAT_1, 'send', { to: B_ADDRESS, body: 'thank you' });
    assert.match(answer, /published/, answer);
    // Beside the answers to the friends of the set-up, one notice.
    const notices = w.google.published.filter(({ message }) => message.attributes.k === 'notice' && message.attributes.to !== w.b.id);
    assert.deepEqual(notices.map((p) => p.client), ['child'], 'published by the child, once');
    assert.equal(chat.pubsub.publishes.length, 0);

    assert.equal(leaseHolder(w.store), holder, 'one holder all the time');
    assert.equal(child.mailroom.state, 'active');
    assert.equal(chat.server.mailroom.state, 'standby');

    // Reading ended the outstanding wake: the next notice wakes at once.
    await w.publish([{ n: 2, toBot: 'kb', wake: true }]);
    await waitFor(() => child.sent.length === 2, { timeoutMs: LONG, what: 'the wake after the read' });
  });
  assert.equal(child.mailroom.state, 'active', 'the chat\'s close changes nothing for the child');
});

test('the child stops while a chat is loaded: the chat\'s server takes the lease; what was woken is not woken again, what came in the gap is stored and woken once', T, async (t) => {
  const w = await world(t);
  const child = await w.child();
  await becomes(child.mailroom, 'active', 'the child to take the lease');
  await withServers(async (open) => {
    // It tries for the lease only when told to, so that there is a gap.
    const chat = await open({ home: w.home, google: w.google, label: 'chat', mailroom: { ...STEADY, acquireEveryMs: 600_000 } });
    const [first] = await w.publish([{ n: 1, toBot: 'kb', wake: true }]);
    await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the child' });
    await within(child.stop(), 10_000, 'the child\'s stop()');
    assert.equal(leaseHolder(w.store), null, 'the gap: nobody holds the lease');
    const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
    chat.server.mailroom.kick();
    await waitFor(() => chat.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the chat\'s server' });
    clearWake(w.store, CHAT_1); // so that only the attempt keeps the first from a second wake
    await sleep(200); // an absence: about ten rounds
    assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kb', 1)]]);
    assert.deepEqual(chat.sent, [[CHAT_2, wakeLine('ops', 1)]]);
    assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
  });
});

test('a chat holds the lease, the child stands by, the last chat closes: the child takes over; the notice of the gap is stored and woken once, one that was already woken is not woken again', T, async (t) => {
  const w = await world(t);
  let child;
  let first;
  await withServers(async (open) => {
    const chat = await open({ home: w.home, google: w.google, label: 'chat' });
    await becomes(chat.server.mailroom, 'active', 'the chat\'s server to take the lease');
    child = await w.child({ mailroom: { ...STEADY, acquireEveryMs: 600_000 } });
    [first] = await w.publish([{ n: 1, toBot: 'kb', wake: true }]);
    await waitFor(() => chat.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the chat\'s server' });
    child.mailroom.kick(); // a try for a lease that a live chat holds
    await sleep(200); // an absence: about ten rounds of the child
    assert.equal(child.mailroom.state, 'standby');
    assert.deepEqual(child.sent, []);
    assert.equal(pulls(child.pubsub), 0, 'on standby the child does not ask Google');
    await chat.close();
    assert.deepEqual(chat.sent, [[CHAT_1, wakeLine('kb', 1)]]);
  });
  assert.equal(leaseHolder(w.store), null, 'the gap: nobody holds the lease');
  const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
  child.mailroom.kick();
  await becomes(child.mailroom, 'active', 'the child to take over');
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the child' });
  clearWake(w.store, CHAT_1); // so that only the attempt keeps the first from a second wake
  await sleep(200); // an absence: about ten rounds
  assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
  assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
  assert.equal(noticeState(w.store, first), 'unread', 'the first still waits for its chat');
  assert.equal(await w.sessionStart(CHAT_1), '{}');
  assert.equal(await w.sessionStart(CHAT_2), '{}');
});

test('the chat\'s process died with the lease after its wake: the child takes over; the notice that came meanwhile is woken once, the one woken before is not', T, async (t) => {
  const w = await world(t);
  let first;
  await withServers(async (open) => {
    const chat = await open({ home: w.home, google: w.google, label: 'chat' });
    [first] = await w.publish([{ n: 1, toBot: 'kb', wake: true }]);
    await waitFor(() => chat.sent.length > 0, { timeoutMs: LONG, what: 'the wake by the chat\'s server' });
  });
  // A second chat's process: a real one, that holds the lease and is killed.
  const dying = await w.s.worker({ file: w.ctx.file, lease: true, holder: 'a chat', takeoverMs: 600_000, renewMs: 50 });
  assert.equal((await dying.request('tryAcquire')).value, true, 'set-up: it holds the lease');
  const child = await w.child({ mailroom: { ...FAST, takeoverMs: 2000, renewMs: 100 } });
  const [second] = await w.publish([{ n: 2, toBot: 'ops', wake: true }]);
  dying.kill('SIGKILL');
  await dying.exited;
  assert.equal(leaseHolder(w.store), 'a chat', 'set-up: the lease was not given back');
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake after the takeover' });
  clearWake(w.store, CHAT_1);
  await sleep(200); // an absence: about ten rounds
  assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
  assert.deepEqual([first, second].map((id) => storedCount(w.store, id)), [1, 1]);
});

test('while the app is closed the child stores notices; the app opens and a chat\'s start tells of its notice first: no wake for that one, one for the other chat', T, async (t) => {
  const w = await world(t);
  let open = false;
  const child = await w.child({ ready: async () => open });
  await becomes(child.mailroom, 'active', 'the child to take the lease');
  const ids = await w.publish([{ n: 1, toBot: 'kb', wake: true }, { n: 2, toBot: 'ops', wake: true }]);
  await w.stored(ids);
  assert.equal(JSON.parse(await w.sessionStart(CHAT_1)).additionalContext, 'heyfleet: 1 unread for kb', 'nothing was claimed while the app was closed');
  open = true;
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake of the other chat' });
  await sleep(200); // an absence: about ten rounds
  assert.deepEqual(child.sent, [[CHAT_2, wakeLine('ops', 1)]]);
  assert.equal(await w.sessionStart(CHAT_2), '{}');
});

test('a notice for information that the child stored wakes its chat, which is told once: no hint beside the wake when it starts', T, async (t) => {
  const w = await world(t);
  const child = await w.child();
  const [id] = await w.publish([{ n: 1, toBot: 'kb', wake: false }]);
  await waitFor(() => child.sent.length > 0, { timeoutMs: LONG, what: 'the wake' });
  assert.equal(await w.sessionStart(CHAT_1), '{}');
  assert.deepEqual(child.sent, [[CHAT_1, wakeLine('kb', 1)]]);
  assert.equal(noticeState(w.store, id), 'unread');
});

test('a wake for a notice for information that definitely failed: the chat is hinted once, when it starts', T, async (t) => {
  const w = await world(t);
  const refused = sendRecorder(false);
  await w.child({ send: refused.send });
  const [id] = await w.publish([{ n: 1, toBot: 'kb', wake: false }]);
  await waitFor(() => refused.calls.length > 0 && holdOf(w.store, CHAT_1) === null, { timeoutMs: LONG, what: 'the failed wake to be given back' });
  assert.equal(JSON.parse(await w.sessionStart(CHAT_1)).additionalContext, 'heyfleet: 1 unread for kb');
  assert.equal(await w.sessionStart(CHAT_1), '{}');
  assert.equal(refused.calls.length, 1, 'tried once');
  assert.equal(w.attempts(id, CHAT_1), 1);
});
