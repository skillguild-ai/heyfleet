// Child process for store.test.js. On { cmd: 'open', file, at } it calls
// openStore(file), reads the journal mode, closes the store and replies.
// With `at`, it starts together with the other children given the same `at`:
// it says it is armed and waits for the test's release, which the test sends
// to all of them at once (helpers/procs.js); no clock lines them up
// (2027-01-01).

import { openStore } from '../../../core/store.js';
import { armed } from './start-together.js';

process.on('disconnect', () => process.exit(0));

function run(m) {
  try {
    const store = openStore(m.file);
    const mode = store.db.prepare('PRAGMA journal_mode').get().journal_mode;
    store.close();
    process.send({ rid: m.rid, ok: true, mode });
  } catch (e) {
    process.send({ rid: m.rid, ok: false, error: { message: String(e && e.message), code: e && e.code } });
  }
}

process.on('message', (m) => {
  if (m.cmd !== 'open') return;
  if (m.at === undefined || m.at === null) run(m);
  else armed(m.rid, () => run(m));
});

process.send({ type: 'ready' });
