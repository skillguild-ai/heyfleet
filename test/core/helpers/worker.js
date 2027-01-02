// Child process for store.test.js and outbox.test.js, started through
// scratch(t).worker (procs.js). argv[2] is JSON: { file, lease, holder,
// takeoverMs, renewMs }. It opens the store (and a Lease if cfg.lease) and
// answers commands sent over IPC as { rid, cmd, ... } with { rid, ok, ... }.
// It uses only the public interface of core/store.js, core/lease.js and
// core/outbox.js.
//
// No command waits on a clock (2027-01-02): each one does its work and
// replies, and the test says when the next one comes. The Lease keeps the
// real Date and its real renewal timer. That decides nothing in the one test
// that uses it (outbox.test.js): no other process tries for that lease, a
// renewal only writes the heartbeat under the holder's own generation, and
// runOutbox and commit check the generation, never the heartbeat's age.

import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { runOutbox } from '../../../core/outbox.js';

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(0));

const errInfo = (e) => ({ message: String(e && e.message), code: e && e.code, name: e && e.name });

let store = null;
let lease = null;
let startError = null;
try {
  store = openStore(cfg.file);
  if (cfg.lease) {
    lease = new Lease(store, { holder: cfg.holder, takeoverMs: cfg.takeoverMs, renewMs: cfg.renewMs });
  }
} catch (e) {
  startError = errInfo(e);
}

const insertMessage = (id) =>
  store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, from_id, to_bot, body, created, expires, account, outcome, state)
       VALUES (?, 'notice', 'from-x', 'bot-y', 'hello', 1, 2, 'acc', 'label only', 'unread')`,
    )
    .run(id);

const commands = {
  tryAcquire: () => ({ value: lease.tryAcquire(), generation: lease.generation, held: lease.held }),

  // Open a write transaction and insert one message; it stays open until
  // 'commitWrite'.
  holdWrite: (m) => {
    store.db.exec('BEGIN IMMEDIATE');
    insertMessage(m.id);
    return {};
  },
  commitWrite: () => { store.db.exec('COMMIT'); return {}; },

  // Holder side of the outbox: one drain of every pending row, replied to
  // once it is done (its results are written by then) with the count.
  runOutbox: async () => ({
    completed: await runOutbox(lease, async ({ kind, payload }) => ({ handledBy: cfg.holder, kind, payload })),
  }),
};

process.on('message', async (m) => {
  const fn = commands[m.cmd];
  if (!fn) {
    process.send({ rid: m.rid, ok: false, error: { message: `unknown command ${m.cmd}` } });
    return;
  }
  try {
    const out = await fn(m);
    process.send({ rid: m.rid, ok: true, ...out });
  } catch (e) {
    process.send({ rid: m.rid, ok: false, error: errInfo(e) });
  }
});

process.send({ type: 'ready', startError });
