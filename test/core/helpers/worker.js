// Child process for store.test.js, lease.test.js and outbox.test.js.
// argv[2] is JSON: { file, lease, holder, takeoverMs, renewMs }.
// It opens the store (and a Lease if cfg.lease) and answers commands sent
// over IPC as { rid, cmd, ... } with { rid, ok, ... }. It reports
// { type: 'lost' } each time the Lease calls onLost.
// It uses only the public interface of core/store.js, core/lease.js and
// core/outbox.js.

import fs from 'node:fs';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { runOutbox } from '../../../core/outbox.js';

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(0));

const errInfo = (e) => ({ message: String(e && e.message), code: e && e.code, name: e && e.name });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let store = null;
let lease = null;
let startError = null;
let lostCount = 0;
try {
  store = openStore(cfg.file);
  if (cfg.lease) {
    lease = new Lease(store, {
      holder: cfg.holder,
      takeoverMs: cfg.takeoverMs,
      renewMs: cfg.renewMs,
      onLost: () => {
        lostCount += 1;
        process.send({ type: 'lost' });
      },
    });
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

  // All racers call tryAcquire at the same wall-clock time m.at.
  tryAcquireAt: async (m) => {
    const wait = m.at - Date.now();
    if (wait > 5) await sleep(wait - 5);
    while (Date.now() < m.at) { /* spin */ }
    return { value: lease.tryAcquire(), generation: lease.generation, held: lease.held };
  },

  // Call tryAcquire every intervalMs until it is true or deadlineMs passes.
  pollAcquire: async (m) => {
    const start = Date.now();
    for (;;) {
      if (lease.tryAcquire() === true) {
        return { value: true, wonAt: Date.now(), elapsedMs: Date.now() - start, generation: lease.generation };
      }
      if (Date.now() - start > m.deadlineMs) return { value: false, elapsedMs: Date.now() - start };
      await sleep(m.intervalMs);
    }
  },

  // Call tryAcquire every intervalMs for durationMs; count the wins.
  tryLoop: async (m) => {
    const start = Date.now();
    let tries = 0;
    let wins = 0;
    while (Date.now() - start < m.durationMs) {
      tries += 1;
      if (lease.tryAcquire() === true) wins += 1;
      await sleep(m.intervalMs);
    }
    return { tries, wins };
  },

  state: () => ({ held: lease.held, generation: lease.generation, lostCount }),
  check: () => ({ value: lease.check() }),
  release: () => { lease.release(); return { held: lease.held }; },

  commitAudit: (m) => {
    let fnCalls = 0;
    lease.commit((s) => {
      fnCalls += 1;
      s.audit({ direction: 'out', id: m.id, kind: 'test' });
    });
    return { fnCalls };
  },

  // Try commit and ack again and again for durationMs. Count what went through.
  workLoop: async (m) => {
    const start = Date.now();
    let commits = 0;
    let acks = 0;
    let commitFnCalls = 0;
    let ackFnCalls = 0;
    const codes = new Set();
    let i = 0;
    while (Date.now() - start < m.durationMs) {
      i += 1;
      try {
        lease.commit((s) => {
          commitFnCalls += 1;
          s.audit({ direction: 'out', id: `${m.idPrefix}${i}`, kind: 'test' });
        });
        commits += 1;
      } catch (e) {
        codes.add(String(e && e.code));
      }
      try {
        await lease.ack(async () => {
          ackFnCalls += 1;
          fs.appendFileSync(m.ackFile, `ack ${i}\n`);
        });
        acks += 1;
      } catch (e) {
        codes.add(String(e && e.code));
      }
      await sleep(10);
    }
    return { commits, acks, commitFnCalls, ackFnCalls, codes: [...codes], rounds: i, held: lease.held, lostCount };
  },

  // Open a write transaction and insert one message. Commit after holdMs, or
  // on 'commitWrite' when holdMs is not given.
  holdWrite: (m) => {
    store.db.exec('BEGIN IMMEDIATE');
    insertMessage(m.id);
    const lockedAt = Date.now();
    if (m.holdMs) {
      setTimeout(() => store.db.exec('COMMIT'), m.holdMs);
    }
    return { lockedAt };
  },
  commitWrite: () => { store.db.exec('COMMIT'); return {}; },

  // Holder side of the outbox: run runOutbox every intervalMs.
  runOutboxLoop: (m) => {
    const loop = async () => {
      for (;;) {
        try {
          await runOutbox(lease, async ({ requestId, kind, payload }) => ({ handledBy: cfg.holder, kind, payload }));
        } catch (e) {
          process.send({ type: 'outboxError', error: errInfo(e) });
        }
        await sleep(m.intervalMs);
      }
    };
    loop();
    return {};
  },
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
