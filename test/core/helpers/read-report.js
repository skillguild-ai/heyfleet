// Shared helpers for the tests of "The sender is told when nobody read a
// notice" (openspec message-delivery): the sending side, A's store with its
// tools, its publisher and its receive loop, all on one clock that only the
// test moves. Not a test file (no .test.js suffix).
//
// - world(): A's store under the test's lease, friends made through
//   core/friends.js, chats through core/chats.js. `reporting` friends have
//   sent one `read` before (for a notice A does not know), through the real
//   receive path.
// - w.send(): the real `send` tool; its row goes out at once through the real
//   publisher to a fake Pub/Sub (w.google).
// - w.run(steps): the real receive loop. Each step is one pull:
//   { at, give }, `at` = the clock when that pull starts, `give` = its batch (or
//   an Error it throws, or a function returning one). The pull lasts until the
//   next step's `at`, except one that throws: it throws at once, and the pause
//   after it lasts until then. After the last step the loop is stopped.
//   The answer says how many reports were stored when each pull started.
// - w.takeOver(): a second mailroom takes the lease from the first, on its own
//   connection to the same store. It has a drain() of its own, and its lease
//   goes to w.run(steps, { lease }).
//
// Set the time zone to UTC in the test file (process.env.TZ) before the first
// text with a local time.

import assert from 'node:assert/strict';
import { setChat } from '../../../core/chats.js';
import { createPublisher } from '../../../core/publisher.js';
import { runOutbox } from '../../../core/outbox.js';
import { receiveBatch, runInbox } from '../../../core/receive.js';
import { createTools } from '../../../core/tools.js';
import {
  A, B, NOW, SECOND, MINUTE, WEEK, ACCOUNT_A, ADDRESS, SUBSCRIPTION,
  certs, hex, makeMessage, makeToken, notice, setup, fakePubSub, takeOver,
} from './messages.js';
import { ACCOUNT, befriendOn, rowsOfKind } from './peers.js';

export const HALF_HOUR = 30 * MINUTE;

// Chat ids as a harness gives them.
export const KB_HOME = 'chat-kb-home';
export const KB_REVIEW = 'chat-kb-review';
export const QA_HOME = 'chat-qa-home';
export const QA_REVIEW = 'chat-qa-review';
export const MAIN_HOME = 'chat-main-home';

// Message ids no other helper uses: 0e 00 .. and a counter.
let counter = 0;
export function freshId() {
  counter += 1;
  const id = Buffer.alloc(16, 0x0e);
  id.writeUInt32BE(counter, 12);
  return id;
}

// A pulled `read` from `from` to A for the notice `noticeId` (32 hex). The
// signed bytes are built by hand (rawSigned), not by the encoder under test.
export function readOf(noticeId, { from = B, created = NOW, id = freshId(), ...rest } = {}) {
  return makeMessage({
    kind: 'read',
    from,
    to: A,
    id,
    created,
    expires: created + WEEK,
    account: ACCOUNT.get(from),
    payload: { notice: Buffer.from(noticeId, 'hex') },
    raw: true,
    ackId: `ack-${hex(id)}`,
    ...rest,
  });
}

// What Google's refusal and a broken answer look like to the publisher.
export const REFUSED_BY_GOOGLE = () => Object.assign(new Error('HTTP 403'), { status: 403 });
export const NO_CLEAR_ANSWER = () => Object.assign(new Error('HTTP 503'), { status: 503 });

const plain = (row) => (row === undefined ? undefined : { ...row });

export const reportRows = (store) =>
  store.db.prepare(`SELECT * FROM messages WHERE kind = 'report' ORDER BY message_id`).all().map(plain);
export const sentRow = (store, id) => plain(store.db.prepare('SELECT * FROM sent WHERE message_id = ?').get(id));
export const sentRows = (store) => store.db.prepare('SELECT * FROM sent ORDER BY message_id').all().map(plain);
export const readRequests = (store) => rowsOfKind(store, 'read');
export const stateOf = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;

// From here on the store refuses to queue a `read`, as a full disk would.
export function failOnQueuedRead(store) {
  store.db.exec(`CREATE TRIGGER no_read_row BEFORE INSERT ON outbox WHEN NEW.kind = 'read'
    BEGIN SELECT RAISE(ABORT, 'the test lets no read be queued'); END`);
}

export async function world(t, { friends = [B], reporting = friends, holds = [[KB_HOME, 'kb']], start = NOW } = {}) {
  const ctx = setup(t, { prefix: 'read-report-' });
  const { store, lease } = ctx;
  const time = { now: start };
  const clock = () => time.now;
  for (const who of friends) befriendOn(store, A, who);
  for (const [chat, bot, name = 'home'] of holds) {
    assert.equal(setChat(store, { chat, bot, name, now: start }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
  }

  // `fail(kind)` gives the error of the next publish, `during(message)` runs
  // while Google has the message and the publisher has no answer yet.
  const google = { messages: [], fail: null, during: null };
  const pubsub = {
    async publish(topic, messages, opts) {
      opts?.guard?.();
      const [message] = messages;
      google.messages.push(message);
      await google.during?.(message);
      const error = google.fail?.(message.attributes.k);
      if (error) throw error;
      return [`p-${google.messages.length}`];
    },
    async pull() {
      throw new Error('the publisher must not pull');
    },
    async acknowledge() {
      throw new Error('the publisher must not acknowledge');
    },
  };
  const publisherOf = (holder) => createPublisher({ lease: holder, identity: A, pubsub, account: ACCOUNT_A, clock });
  const handler = publisherOf(lease);
  const drain = () => runOutbox(lease, handler);
  const w = { ...ctx, time, clock, google, handler, drain, mailroom: true, errors: [] };

  const make = (over = {}) =>
    createTools({
      store,
      identity: A,
      address: ADDRESS.get(A),
      account: ACCOUNT_A,
      submitTimeoutMs: 3000,
      pollMs: 5,
      clock,
      kick: () => {
        if (w.mailroom) drain().catch((error) => w.errors.push(error));
      },
      ...over,
    });
  w.toolsWith = make;
  w.tools = make();

  // A notice to B's chat kb-b, from the chat that holds kb/home unless given.
  w.send = async (over = {}, { chat = KB_HOME, status = 'published', tools = w.tools } = {}) => {
    const out = await tools.send({ to: `${ADDRESS.get(B)}/kb-b`, body: 'please look at PR #4', ...over }, { chat });
    assert.deepEqual(w.errors, [], 'the outbox drain had no error');
    assert.equal(out.status, status, out.text);
    return out;
  };
  w.inbox = (chat = KB_HOME) => w.tools.inbox({}, { chat });
  w.reports = () => reportRows(store);

  w.receive = async (messages, { now = time.now, certs: keys = certs } = {}) => {
    const out = await receiveBatch({
      lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: messages.map((m) => m.pulled), now, certs: keys,
    });
    return out.results;
  };

  w.takeOver = async () => {
    const next = await takeOver(ctx.s, ctx.file);
    const publish = publisherOf(next);
    return { lease: next, drain: () => runOutbox(next, publish) };
  };

  w.run = async (steps, { certs: keys = certs, lease: holder = lease } = {}) => {
    const controller = new AbortController();
    const seen = [];
    const starts = [];
    const errors = [];
    let next = 0;
    let after = null; // the clock after the pause that follows an error
    let pauses = 0;
    time.now = steps[0].at;
    const client = {
      async pull() {
        seen.push(w.reports().length);
        const step = steps[next];
        if (step === undefined) {
          controller.abort();
          return [];
        }
        next += 1;
        starts.push(time.now);
        const until = steps[next]?.at ?? time.now;
        const given = typeof step.give === 'function' ? await step.give() : step.give ?? [];
        if (given instanceof Error) {
          after = until;
          throw given;
        }
        if (given.length > 0 && step.ackFails) after = until;
        else time.now = until;
        return given.map((m) => m.pulled);
      },
      async acknowledge() {
        if (steps[next - 1]?.ackFails) throw new Error('the acknowledgement failed');
      },
    };
    const counts = await runInbox({
      lease: holder, pubsub: client, subscription: SUBSCRIPTION, identity: A, clock, certs: keys, signal: controller.signal,
      sleep: async () => {
        pauses += 1;
        if (pauses > 200) controller.abort(); // a loop that only pauses must end too
        if (after !== null) {
          time.now = after;
          after = null;
        }
      },
      onError: (error) => errors.push(error),
    });
    assert.deepEqual(starts, steps.map((s) => s.at), 'set-up: each pull started when the test says');
    return { seen, counts, errors: errors.map((e) => e.message) };
  };

  for (const who of reporting) {
    const [result] = await w.receive([readOf(hex(freshId()), { from: who, created: start - SECOND })]);
    assert.equal(result.result, 'applied', `set-up: a first read of ${ADDRESS.get(who)} is taken (${result.reason})`);
  }
  return w;
}

// A notice from B that cannot be handled for now: its account proof needs
// Google's keys. Give w.run `certs: noKeys` with it.
export const waitsForKeys = (created) => {
  const id = freshId();
  return notice({
    id, ackId: `ack-${hex(id)}`, created, wake: true,
    token: (signed) => makeToken({ signed, email: ACCOUNT.get(B), iatMs: created }),
  });
};
export const noKeys = async () => {
  throw new Error('the test gives no Google keys');
};
