// Two real stores that talk through a fake Google (helpers/google.js), each
// with its own mailroom (core/mailroom.js): a notice goes out, is read on the
// other side, the `read` comes back; and when the other app is closed, the
// sender is told. Then what parts of version 0.3.0 do with the new kind, since
// they can still run beside this version after an update (2026-12-22).
// Spec: openspec message-delivery "The sender is told when nobody read a
//   notice"; secure-messages "A version from before the sixth kind".
//
// Both mailrooms take the message times from one clock that the test moves by
// hand. Their loops, leases and sends run on a second clock, Node's mock timers
// (fixtures/held-clock.js), which only the test moves while it waits, each time
// up to a limit: no real time decides a result, and what does not come by its
// limit is an assertion (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setChat } from '../../core/chats.js';
import { startMailroom } from '../../core/mailroom.js';
import { listUnread, readInbox } from '../../core/notices.js';
import { runOutbox } from '../../core/outbox.js';
import { openStore } from '../../core/store.js';
import { createTools } from '../../core/tools.js';
import { A, B, NOW, SECOND, MINUTE, HOUR, DAY, ACCOUNT_A, ACCOUNT_B, ADDRESS, certs, hex, notice } from './helpers/messages.js';
import { befriendOn, idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { scratch } from './helpers/procs.js';
import { KQ_HOME, world, readRequests, reportRows, sentRow, stateOf } from './helpers/read-report.js';
import { heldClock } from './fixtures/held-clock.js';
import { pullsOut, watch } from './fixtures/held-watch.js';

const FAST = { takeoverMs: 5000, renewMs: 500, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom gets no access token from the test');
  },
};

// How long the fake Google holds an empty pull, on the held clock.
const EMPTY_WAIT_MS = 10;

// One identity on its own machine: a store, its tools, and a mailroom that the
// test opens and closes like the app it runs in.
function machine(s, clock, google, time, who, account, bot) {
  const store = openStore(path.join(s.dir, `${idText(who.id)}.db`));
  s.onCleanup(() => store.close());
  const inbox = `inbox-${idText(who.id)}`;
  const directory = `dir-${idText(who.id)}`;
  google.addSubscription(inbox);
  google.addSubscription(directory);
  const chat = `chat-${bot}`;
  const m = { store, chat, inbox, room: null, errors: [], client: null };
  m.open = () => {
    m.client = google.client(bot);
    m.out = pullsOut(m.client, EMPTY_WAIT_MS);
    m.room = startMailroom({
      store, identity: who, project: 'heyfleet-test', address: ADDRESS.get(who), account, pubsub: m.client, tokens: TOKENS,
      inboxSubscription: inbox, directorySubscription: directory, certs, clock: () => time.now, ...FAST,
      onError: (error) => m.errors.push(error.message),
    });
  };
  // The stop waits for the pulls that are out, and no longer.
  m.close = async () => {
    const room = m.room;
    if (!room) return;
    m.room = null;
    const left = m.out();
    await clock.finish(room.stop(), `the mailroom of ${bot} to stop`, left);
  };
  m.tools = createTools({
    store, identity: who, address: ADDRESS.get(who), account, submitTimeoutMs: 5000, pollMs: 10, clock: () => time.now,
    kick: () => m.room?.kick(),
  });
  m.unread = () => listUnread(store, { chat, now: time.now });
  // Waits until `n` more inbox pulls have started and ended with nothing left
  // over, and 20 ms more; `check` holds after each millisecond of that.
  m.pulls = async (n, check) => {
    const count = () => m.client.calls.filter((c) => c.op === 'pull' && c.sub === inbox).length;
    const goal = count() + n + 1;
    await clock.until(() => {
      check();
      return count() >= goal;
    }, `${n} more pulls of ${bot}`, 10_000);
    await watch(clock, 20, check);
  };
  return m;
}

test('two machines: a notice that is read comes back as a `read` and nothing is reported; one that nobody fetched is reported once, and the report goes when it is read after all', { timeout: 60_000 }, async (t) => {
  const s = scratch(t, 'read-two-');
  const clock = heldClock(t, NOW);
  const time = { now: NOW };
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  const a = machine(s, clock, google, time, A, ACCOUNT_A, 'asker');
  const b = machine(s, clock, google, time, B, ACCOUNT_B, 'helper');
  befriendOn(a.store, A, B);
  befriendOn(b.store, B, A);
  for (const [m, bot] of [[a, 'asker'], [b, 'helper']]) setChat(m.store, { chat: m.chat, bot, now: NOW });
  const send = async (body) => {
    // A send gives up after its submitTimeoutMs, 5000 ms.
    const out = await clock.finish(a.tools.send({ to: `${ADDRESS.get(B)}/helper`, body }, { chat: a.chat }), `the send of "${body}"`, 6000);
    assert.equal(out.status, 'published', out.text);
    return out;
  };
  const readOnB = async (body) => {
    await clock.until(() => b.unread().length === 1, `"${body}" on the other machine`, 10_000);
    const { notices } = await b.tools.inbox({}, { chat: b.chat });
    assert.deepEqual(notices.map((n) => n.body), [body]);
  };
  const settled = (id) => clock.until(() => sentRow(a.store, id).state === 'read', 'its read', 10_000);

  try {
    a.open();
    b.open();
    // The first notice: the other side has reported nothing yet.
    const first = await send('first');
    assert.match(first.text, /has not reported reading a notice so far/);
    await readOnB('first');
    await settled(first.messageId);

    // The second: now it is judged, and it is read in time.
    const second = await send('second');
    assert.match(second.text, /If nobody reads it within 30 minutes, Heyfleet tells asker\/home here\./);
    time.now += 10 * MINUTE;
    // The asker's mailroom looks for overdue notices while this one is unread.
    await a.pulls(3, () => assert.equal(reportRows(a.store).length, 0, 'nothing to report after 10 of the 30 minutes'));
    await readOnB('second');
    await settled(second.messageId);
    const pkgVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    const reads = google.published.filter((p) => p.message.attributes.k === 'read');
    assert.deepEqual(reads.map((p) => p.message.attributes), Array(2).fill({ v: '1', k: 'read', to: idText(A.id), heyfleet: pkgVersion }));
    time.now += 2 * HOUR;
    await a.pulls(3, () => assert.deepEqual(a.unread(), [], 'nothing to report'));

    // The other app is closed: nobody fetches the third.
    await b.close();
    const callsClosed = b.client.calls.length;
    const third = await send('third');
    await a.pulls(3, () => {
      assert.deepEqual(a.unread(), [], 'not yet');
      assert.equal(b.client.calls.length, callsClosed, 'the closed app calls Google no more');
    });
    time.now += 31 * MINUTE;
    await clock.until(() => a.unread().length === 1, 'the report', 10_000);
    const [report] = a.unread();
    assert.equal(report.messageId, `report-${third.messageId}`);
    assert.equal(report.report, true);
    await a.pulls(3, () => assert.equal(reportRows(a.store).length, 1, 'one report'));
    assert.equal(google.queued(b.inbox), 1, 'the notice still waits there');

    // The other app opens again and its chat reads the notice.
    b.open();
    await readOnB('third');
    await clock.until(() => a.unread().length === 0, 'the report to go', 10_000);
    assert.equal((await a.tools.inbox({}, { chat: a.chat })).notices.length, 0);
    assert.deepEqual([a.errors, b.errors], [[], []], 'no mailroom errors');

    await a.close();
    await b.close();
    const calls = () => [a.client.calls.length, b.client.calls.length];
    const atClose = calls();
    await watch(clock, 100, () => assert.deepEqual(calls(), atClose, 'no Google call after the stops'));
  } finally {
    // One at a time: each stop is bounded on the one clock.
    await a.close();
    await b.close();
  }
});

// ------------------------------------------------------------ parts of 0.3.0

const T = { timeout: 30_000 };

// The two checks with which 0.3.0 begins on each pulled message, as they stand
// in that version. A message they refuse is acknowledged with one log line.
function refusalOf030({ attributes: a }) {
  if (a.v !== '1') return 'version';
  if (!new Set(['hello', 'accept', 'rotate', 'notice']).has(a.k)) return 'kind';
  return null;
}

async function withOneRead(t) {
  const w = await world(t, { reporting: [] });
  const [result] = await w.receive([notice({ n: 1, toBot: 'kq', wake: true, created: NOW - SECOND, expires: NOW + DAY })]);
  assert.equal(result.result, 'stored', 'set-up');
  readInbox(w.store, { chat: KQ_HOME, now: NOW });
  assert.equal(readRequests(w.store).length, 1, 'set-up: one read is queued');
  return w;
}

test('A version from before the sixth kind: the read we publish says its kind outside the seal, so 0.3.0 refuses it as an unknown kind', T, async (t) => {
  heldClock(t, NOW);
  const w = await withOneRead(t);
  await w.drain();
  assert.equal(w.google.messages.length, 1);
  assert.equal(refusalOf030(w.google.messages[0]), 'kind', 'not "version": nothing else about the message changed');
});

test('an old mailroom of 0.3.0 closes a queued read as not sent: the notice stays read, and nothing else is touched', T, async (t) => {
  heldClock(t, NOW);
  const w = await withOneRead(t);
  const before = w.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n;
  // Its publisher's answer to a kind it does not know.
  assert.equal(await runOutbox(w.lease, async () => ({ status: 'not-sent', reason: 'unknown request kind' })), 1);
  assert.deepEqual(readRequests(w.store).map((r) => [r.status, r.result]), [['done', { status: 'not-sent', reason: 'unknown request kind' }]]);
  assert.equal(stateOf(w.store, hex(Buffer.alloc(16, 1))), 'read');
  assert.equal(await w.drain(), 0, 'this version does not take it up again');
  assert.equal(w.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n, before);
  // The next notice is read and answered for as usual.
  await w.receive([notice({ n: 2, toBot: 'kq', wake: true, created: NOW - SECOND, expires: NOW + DAY })]);
  readInbox(w.store, { chat: KQ_HOME, now: NOW });
  assert.equal(await w.drain(), 1);
  assert.equal(w.google.messages.at(-1).attributes.k, 'read');
});
