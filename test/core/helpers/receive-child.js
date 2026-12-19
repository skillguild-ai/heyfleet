// Child process for receive.test.js (issue 13, crash tests). argv[2] is JSON:
// { file, holder, takeoverMs, renewMs }. It opens the store and a Lease on it
// and answers commands sent over IPC as { rid, cmd, ... } with { rid, ok, ... }.
//
// 'receive' starts receiveBatch and replies at once. Then:
// - with hang: 'certs', the certs function reports { type: 'in-certs' } and
//   never returns, so the child stops before any commit;
// - with hang: 'ack', the fake acknowledge reports { type: 'acking', ackIds }
//   and never returns, so the child stops after the commit, before the ack.
// The parent kills it with SIGKILL there. If receiveBatch ends instead, the
// child reports { type: 'received', results } or { type: 'receiveError', error }.
// It uses only the public interface of core/store.js, core/lease.js and
// core/receive.js. Buffers travel over IPC as base64.

import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import * as receive from '../../../core/receive.js';

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(0));

const errInfo = (e) => ({ message: String(e && e.message), code: e && e.code, name: e && e.name });
const never = () => new Promise(() => {});

let store = null;
let lease = null;
let startError = null;
try {
  store = openStore(cfg.file);
  lease = new Lease(store, { holder: cfg.holder, takeoverMs: cfg.takeoverMs, renewMs: cfg.renewMs });
} catch (e) {
  startError = errInfo(e);
}

const fromWire = (m) => ({ ...m, data: Buffer.from(m.data, 'base64') });
const identityFromWire = (i) => Object.fromEntries(Object.entries(i).map(([k, v]) => [k, Buffer.from(v, 'hex')]));

const commands = {
  acquire: () => ({ value: lease.tryAcquire(), generation: lease.generation }),

  receive: (m) => {
    const pubsub = {
      async acknowledge(sub, ackIds) {
        process.send({ type: 'acking', ackIds: [...ackIds] });
        if (m.hang === 'ack') await never();
      },
    };
    const certs = async () => {
      process.send({ type: 'in-certs' });
      if (m.hang === 'certs') await never();
      return m.keys;
    };
    Promise.resolve()
      .then(() =>
        receive.receiveBatch({
          lease,
          pubsub,
          subscription: m.subscription,
          identity: identityFromWire(m.identity),
          batch: m.batch.map(fromWire),
          now: m.now,
          certs,
        }),
      )
      .then(
        (out) => process.send({ type: 'received', results: out?.results ?? null }),
        (e) => process.send({ type: 'receiveError', error: errInfo(e) }),
      );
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
