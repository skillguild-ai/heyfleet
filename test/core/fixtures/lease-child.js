// Child process for lease.test.js: a Lease on a store in a process of its own,
// like helpers/worker.js, but with its Date and its timers (setTimeout,
// setInterval) held by Node's mock timers. Its clock moves only on the
// parent's command ('move', 'setTime'), so its lease ages and is renewed when
// the test says so, not when this machine gets to it.
// argv[2] is JSON: { file, holder, takeoverMs, renewMs, now }. Commands come
// over IPC as { rid, cmd, ... } and are answered with { rid, ok, ... }. It says
// { type: 'lost' } each time the Lease calls onLost, and { type: 'armed' } once
// 'tryAcquireOn' waits for its signal.

import fs from 'node:fs';
import { mock } from 'node:test';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(0));

const errInfo = (e) => ({ message: String(e && e.message), code: e && e.code, name: e && e.name });

let store = null;
let lease = null;
let startError = null;
let lostCount = 0;
try {
  store = openStore(cfg.file);
  // After the store is open, and before the Lease takes Date.now as its clock.
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: cfg.now });
  lease = new Lease(store, {
    holder: cfg.holder,
    takeoverMs: cfg.takeoverMs,
    renewMs: cfg.renewMs,
    onLost: () => {
      lostCount += 1;
      process.send({ type: 'lost' });
    },
  });
} catch (e) {
  startError = errInfo(e);
}

const taken = () => ({ value: lease.tryAcquire(), generation: lease.generation, held: lease.held });

const commands = {
  tryAcquire: taken,

  // For racers: each waits on one signal, the file m.go, and then tries at
  // once. No clock lines them up. A parent that is gone ends the wait too.
  tryAcquireOn: async (m) => {
    const parent = process.ppid;
    await new Promise((resolve) => process.send({ type: 'armed' }, resolve));
    while (!fs.existsSync(m.go) && process.ppid === parent) { /* spin */ }
    return taken();
  },

  state: () => ({ held: lease.held, generation: lease.generation, lostCount }),
  check: () => ({ value: lease.check() }),
  release: () => { lease.release(); return { held: lease.held }; },

  // Moves this process's clock one millisecond at a time, turning the event
  // loop after each: the renewals that come due run at their own time, and a
  // wait that one of them arms still falls inside the move.
  move: async (m) => {
    for (let i = 0; i < m.ms; i += 1) {
      mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return {};
  },
  // Puts the clock ahead, as a process finds it after it stood still: no timer
  // has had its turn yet.
  setTime: (m) => { mock.timers.setTime(m.now); return {}; },

  commitAudit: (m) => {
    let fnCalls = 0;
    lease.commit((s) => {
      fnCalls += 1;
      s.audit({ direction: 'out', id: m.id, kind: 'test' });
    });
    return { fnCalls };
  },

  // Try commit and then ack, m.rounds times. Count what went through.
  work: async (m) => {
    let commits = 0;
    let acks = 0;
    let commitFnCalls = 0;
    let ackFnCalls = 0;
    const codes = new Set();
    let rounds = 0;
    while (rounds < m.rounds) {
      rounds += 1;
      try {
        lease.commit((s) => {
          commitFnCalls += 1;
          s.audit({ direction: 'out', id: `${m.idPrefix}${rounds}`, kind: 'test' });
        });
        commits += 1;
      } catch (e) {
        codes.add(String(e && e.code));
      }
      try {
        await lease.ack(async () => {
          ackFnCalls += 1;
          fs.appendFileSync(m.ackFile, `ack ${rounds}\n`);
        });
        acks += 1;
      } catch (e) {
        codes.add(String(e && e.code));
      }
    }
    return { commits, acks, commitFnCalls, ackFnCalls, codes: [...codes], rounds };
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
