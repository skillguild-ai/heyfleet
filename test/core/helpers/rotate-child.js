// A process that runs one real rotate with fakes (issue 130; started by
// rotateInChild of stop-points.js) and prints its result as JSON.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import { rotate } from '../../../core/rotate.js';
import { fakeGoogle } from './setup-fakes.js';
import { failIdentitySwitch } from './stop-points.js';

const { harness, home, env, at, crash } = JSON.parse(process.argv[2]);
if (crash === 'after-switch') {
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    if (path.basename(String(to)) !== 'identity.json') return;
    fs.writeSync(1, JSON.stringify({ ok: false, stopped: 'after-switch' }));
    process.exit(0);
  };
} else if (crash) failIdentitySwitch();
const result = await rotate({
  harness,
  home,
  env,
  gcloud: 'gcloud',
  nodeVersion: '26.11.1',
  makePubSub: fakeGoogle().makePubSub,
  now: () => at,
  leaseWaitMs: 0,
  leasePollMs: 10,
});
process.stdout.write(JSON.stringify(result));
