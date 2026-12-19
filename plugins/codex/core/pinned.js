// The lease at the network boundary, in one place (issue 14 review).
//
// pin(lease) gives stillMine(): it throws AGENT_MSG_LEASE_LOST whenever the
// lease is no longer held under the generation it had when pinned.
// bindPubSub(pubsub, stillMine) gives a Pub/Sub client whose every pull,
// acknowledge, publish and seek checks stillMine first and passes it as the
// guard core/pubsub.js runs after the token lookup, right before each
// request. So a holder that lost the lease while it waited anywhere (say, for
// a token) sends nothing more, and every mailroom path gets the check without
// having to remember it.

import { leaseLostError } from './lease.js';

export function pin(lease) {
  if (!lease?.check()) throw leaseLostError();
  const generation = lease.generation;
  return () => {
    if (!lease.check() || lease.generation !== generation) throw leaseLostError();
  };
}

export function bindPubSub(pubsub, stillMine) {
  const guarded = (opts = {}) => {
    const extra = opts.guard;
    return {
      ...opts,
      guard: () => {
        stillMine();
        extra?.();
      },
    };
  };
  return {
    async publish(topic, messages, opts) {
      stillMine();
      return pubsub.publish(topic, messages, guarded(opts));
    },
    async pull(subscription, opts) {
      stillMine();
      return pubsub.pull(subscription, guarded(opts));
    },
    async acknowledge(subscription, ackIds, opts) {
      stillMine();
      return pubsub.acknowledge(subscription, ackIds, guarded(opts));
    },
    async seek(subscription, time, opts) {
      stillMine();
      return pubsub.seek(subscription, time, guarded(opts));
    },
  };
}
