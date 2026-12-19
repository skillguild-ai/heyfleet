// Child process for store.test.js. On { cmd: 'open', file, at } it waits for
// the wall-clock time `at` (so two children start together), calls
// openStore(file), reads the journal mode, closes the store and replies.

import { openStore } from '../../../core/store.js';

process.on('disconnect', () => process.exit(0));

process.on('message', async (m) => {
  if (m.cmd !== 'open') return;
  const wait = m.at - Date.now();
  if (wait > 5) await new Promise((r) => setTimeout(r, wait - 5));
  while (Date.now() < m.at) { /* spin to line up with the other child */ }
  try {
    const store = openStore(m.file);
    const mode = store.db.prepare('PRAGMA journal_mode').get().journal_mode;
    store.close();
    process.send({ rid: m.rid, ok: true, mode });
  } catch (e) {
    process.send({ rid: m.rid, ok: false, error: { message: String(e && e.message), code: e && e.code } });
  }
});

process.send({ type: 'ready' });
