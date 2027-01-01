// An in-memory fake of Google Pub/Sub for the mailroom and tool-server
// tests. Not a test file (no .test.js suffix).
//
// - publish('messages', ...) delivers each message to the subscription
//   `inbox-<attributes.to>`, if it exists (the inbox filter of docs/design.md).
// - publish('directory', ...) delivers to every `dir-*` subscription.
// - Other topics are recorded only.
// - pull returns what is queued (at most 50), after a short wait when empty;
//   a pulled message not acknowledged within redeliverMs is delivered again.
//   The wait is emptyWait({ subscription, ms: emptyWaitMs, signal }) when the
//   test gives one (its own clock or event, 2027-01-01), else emptyWaitMs on
//   this process's setTimeout, looked up at each call, so a test that holds
//   setTimeout holds it too.
// - acknowledge removes.
// - seek puts every message that was ever published to the directory topic back
//   into the queue of a `dir-*` subscription, also one from before the subscription
//   was added (2026-12-24). The time is recorded and not used as a filter: the
//   tests run on clocks of their own, and a message here has no time of publishing.
// Subscriptions exist only once added (addSubscription). Every call is
// recorded per client, so a test can see which process pulled or published.

import { PubSubError } from '../../../core/pubsub.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function fakeGoogle({
  emptyWaitMs = 20,
  redeliverMs = 2000,
  messagesTopic = 'messages',
  directoryTopic = 'directory',
  emptyWait = () => sleep(emptyWaitMs),
} = {}) {
  const subs = new Map(); // name -> { queue: [], outstanding: Map(ackId -> { message, at }) }
  const published = []; // { topic, message, client }
  let seq = 0;
  let acks = 0;

  function addSubscription(name) {
    if (!subs.has(name)) subs.set(name, { queue: [], outstanding: new Map() });
  }

  function deliver(name, message) {
    subs.get(name)?.queue.push(message);
  }

  function requeue(sub) {
    const now = Date.now();
    for (const [ackId, { message, at }] of sub.outstanding) {
      if (now - at >= redeliverMs) {
        sub.outstanding.delete(ackId);
        sub.queue.push(message);
      }
    }
  }

  // One client per process under test; `hooks` may make calls fail:
  // hooks.pull(sub) / hooks.publish(topic, messages) / hooks.seek(sub, time) return an Error to throw, or nothing.
  function client(label = 'client', hooks = {}) {
    const calls = [];
    const c = {
      label,
      calls,
      get pulls() {
        return calls.filter((x) => x.op === 'pull').length;
      },
      get publishes() {
        return calls.filter((x) => x.op === 'publish');
      },
      async publish(topic, messages, opts = {}) {
        // Like the real client: the caller's guard runs right before the
        // request, and a guard that throws stops it.
        opts?.guard?.();
        if (!Array.isArray(messages) || messages.length === 0) throw new TypeError('publish needs a non-empty array of messages');
        for (const m of messages) {
          if (!(m?.data instanceof Uint8Array)) throw new TypeError('publish needs data as bytes');
          for (const v of Object.values(m.attributes ?? {})) {
            if (typeof v !== 'string') throw new TypeError('publish needs string attribute values');
          }
        }
        calls.push({ op: 'publish', topic, messages });
        const failure = hooks.publish?.(topic, messages);
        if (failure) throw failure;
        const ids = [];
        for (const m of messages) {
          seq += 1;
          const message = { messageId: `m${seq}`, data: Buffer.from(m.data), attributes: { ...(m.attributes ?? {}) } };
          published.push({ topic, message, client: label });
          ids.push(message.messageId);
          if (topic === messagesTopic) deliver(`inbox-${message.attributes.to}`, message);
          else if (topic === directoryTopic) for (const name of subs.keys()) if (name.startsWith('dir-')) deliver(name, message);
        }
        return ids;
      },
      async pull(subscription, opts = {}) {
        opts?.guard?.();
        calls.push({ op: 'pull', sub: subscription });
        const failure = hooks.pull?.(subscription);
        if (failure) throw failure;
        const sub = subs.get(subscription);
        if (!sub) throw new PubSubError('NOT_FOUND', `pull ${subscription}: HTTP 404 NOT_FOUND`, 404);
        requeue(sub);
        if (sub.queue.length === 0) {
          await emptyWait({ subscription, ms: emptyWaitMs, signal: opts?.signal });
          requeue(sub);
        }
        opts?.guard?.();
        const batch = sub.queue.splice(0, 50);
        return batch.map((message) => {
          acks += 1;
          const ackId = `${subscription}-ack-${acks}`;
          sub.outstanding.set(ackId, { message, at: Date.now() });
          return { ackId, messageId: message.messageId, data: Buffer.from(message.data), attributes: { ...message.attributes } };
        });
      },
      async acknowledge(subscription, ackIds, opts = {}) {
        opts?.guard?.();
        calls.push({ op: 'acknowledge', sub: subscription, ackIds: [...ackIds] });
        const sub = subs.get(subscription);
        if (!sub) throw new PubSubError('NOT_FOUND', `acknowledge ${subscription}: HTTP 404 NOT_FOUND`, 404);
        for (const id of ackIds) sub.outstanding.delete(id);
      },
      // `time` as the real client takes it, a Date or Unix milliseconds; recorded as the latter.
      async seek(subscription, time, { guard } = {}) {
        const ms = time instanceof Date ? time.getTime() : time;
        if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError('seek needs a Date or Unix milliseconds');
        guard?.();
        calls.push({ op: 'seek', sub: subscription, time: ms });
        const failure = hooks.seek?.(subscription, ms);
        if (failure) throw failure;
        const sub = subs.get(subscription);
        if (!sub) throw new PubSubError('NOT_FOUND', `seek ${subscription}: HTTP 404 NOT_FOUND`, 404);
        if (!subscription.startsWith('dir-')) return;
        sub.outstanding.clear();
        sub.queue = published.filter((p) => p.topic === directoryTopic).map((p) => p.message);
      },
    };
    return c;
  }

  return {
    addSubscription,
    client,
    published,
    queued: (name) => subs.get(name)?.queue.length ?? 0,
    outstanding: (name) => subs.get(name)?.outstanding.size ?? 0,
  };
}
