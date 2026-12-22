// A process that runs one real setup with fakes (issue 130; started by
// setupInChild of stop-points.js) and prints its result as JSON.
// Not a test file (no .test.js suffix).

import { setup } from '../../../core/setup.js';
import { fakeGoogle } from './setup-fakes.js';

const { harness, home, env, at, options } = JSON.parse(process.argv[2]);
const result = await setup({
  harness,
  home,
  env,
  gcloud: 'gcloud',
  codexPaths: [],
  nodeVersion: '26.11.1',
  username: 'owner',
  hostname: 'mac-mini.local',
  makePubSub: fakeGoogle().makePubSub,
  now: () => at,
  leaseWaitMs: 0,
  leasePollMs: 10,
  ...options,
});
process.stdout.write(JSON.stringify(result));
