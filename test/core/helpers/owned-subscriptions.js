// A guard for live tests (issue 10, interface-round2.md section 3): a live test
// never seeks, pulls from, reuses or deletes a subscription another run owns.
// Not a test file (no .test.js suffix); its own tests are
// test/core/owned-subscriptions.test.js.
//
// One registry per run; wrap() each Pub/Sub client of that run with it.
// - A name goes on `created` (the cleanup list) only when its create answered
//   (resolved), and before the create call returns, so any later step that
//   fails still leaves it on the list.
// - A create answered ALREADY_EXISTS (409), a name that already exists before
//   this run created it (getSubscription finds it), and a name created twice
//   are hard failures: an Error with code NOT_OURS, never ALREADY_EXISTS, so no
//   caller mistakes it for a subscription it may reuse. Nothing is registered.
// - seek, pull and acknowledge refuse a name this run did not create, without
//   calling the client.
// - publish passes through (topics are not guarded here).

export const NOT_OURS = 'TEST_NOT_OURS';

function notOurs(name, why) {
  const error = new Error(`${name}: ${why}; this run never reuses, seeks, pulls or deletes it`);
  error.code = NOT_OURS;
  return error;
}

export function ownedSubscriptions() {
  const created = [];
  const tried = new Set();
  const owns = (name) => created.includes(name);
  const mustOwn = (name, op) => {
    if (!owns(name)) throw notOurs(name, `${op} of a subscription this run did not create`);
  };

  function wrap(client) {
    return {
      async getSubscription(name) {
        const sub = await client.getSubscription(name);
        if (sub != null && !owns(name)) throw notOurs(name, 'already exists, not created by this run');
        return sub;
      },
      async createSubscription(name, opts) {
        if (tried.has(name)) throw notOurs(name, 'used twice in this run');
        tried.add(name);
        let sub;
        try {
          sub = await client.createSubscription(name, opts);
        } catch (error) {
          if (error?.code === 'ALREADY_EXISTS') throw notOurs(name, 'create answered 409 ALREADY_EXISTS');
          throw error;
        }
        created.push(name);
        return sub;
      },
      async seek(name, time) {
        mustOwn(name, 'seek');
        return client.seek(name, time);
      },
      async pull(name, opts) {
        mustOwn(name, 'pull');
        return client.pull(name, opts);
      },
      async acknowledge(name, ackIds, opts) {
        mustOwn(name, 'acknowledge');
        return client.acknowledge(name, ackIds, opts);
      },
      publish(topic, messages) {
        return client.publish(topic, messages);
      },
    };
  }

  return { created, owns, wrap };
}
