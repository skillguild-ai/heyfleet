// Child process for identity.test.js. Waits for { cmd: 'go', at } over IPC,
// then (at that wall-clock time, so several children start together) calls
// loadOrCreateIdentity(dir) and replies with the values as hex.

import { loadOrCreateIdentity } from '../../../core/identity.js';

const dir = process.argv[2];
process.on('disconnect', () => process.exit(0));

const hex = (b) => (b == null ? null : Buffer.from(b).toString('hex'));

process.on('message', async (m) => {
  if (m.cmd !== 'go') return;
  if (m.at) {
    const wait = m.at - Date.now();
    if (wait > 5) await new Promise((r) => setTimeout(r, wait - 5));
    while (Date.now() < m.at) { /* spin to line up with the other children */ }
  }
  try {
    const ident = loadOrCreateIdentity(dir);
    process.send({
      rid: m.rid,
      ok: true,
      identity: ident && {
        id: hex(ident.id),
        xwingSeed: hex(ident.xwingSeed),
        ed25519Seed: hex(ident.ed25519Seed),
        mldsaSeed: hex(ident.mldsaSeed),
      },
    });
  } catch (e) {
    process.send({ rid: m.rid, ok: false, error: { message: String(e && e.message), code: e && e.code } });
  }
});

process.send({ type: 'ready' });
