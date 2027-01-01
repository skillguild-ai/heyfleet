// Child process for identity.test.js. Waits for { cmd: 'go', at } over IPC,
// then calls loadOrCreateIdentity(dir) and replies with the values as hex.
// With `at`, it starts together with the other children given the same `at`:
// it says it is armed and waits for the test's release, which the test sends
// to all of them at once (helpers/procs.js); no clock lines them up
// (2027-01-01).

import { loadOrCreateIdentity } from '../../../core/identity.js';
import { armed } from './start-together.js';

const dir = process.argv[2];
process.on('disconnect', () => process.exit(0));

const hex = (b) => (b == null ? null : Buffer.from(b).toString('hex'));

function run(m) {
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
}

process.on('message', (m) => {
  if (m.cmd !== 'go') return;
  if (m.at === undefined || m.at === null) run(m);
  else armed(m.rid, () => run(m));
});

process.send({ type: 'ready' });
