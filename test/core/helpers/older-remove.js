// A friend removed by a program from before permissions were kept: version
// 0.5.2 runs this statement on `friends`. It clears other tables too, but it
// does not know the table `allowed` and leaves its rows. `id` is the id text.
// Not a test file (no .test.js suffix).

export function removeAsOlderVersion(store, id, now) {
  store.db
    .prepare(
      `INSERT INTO friends (id, state, removed_at) VALUES (?, 'removed', ?)
       ON CONFLICT (id) DO UPDATE SET state = 'removed', owner_added_at = NULL,
         outstanding_request = NULL, pinned_keys = NULL, previous_keys = NULL,
         address = NULL, removed_at = excluded.removed_at`,
    )
    .run(id, now);
}
