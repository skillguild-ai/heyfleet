## Why

When an active mailroom stops or loses its lease, both its inbox and directory loops are usually waiting inside a Google Pub/Sub `:pull` HTTP request (held ~18.5 s when empty, up to 40 s), a token lookup, or a retry pause (issue 160). Because `core/pubsub.js` `pull` does not take the mailroom's `AbortSignal`, `mailroom.stop()` releases the lease at once but waits on those pulls: a pull left open after the lease is gone can take messages that nobody acknowledges for 60 s, and in Orca the plugin worker misses Orca's 2 s shutdown window (`did not exit within 2000ms of shutdown`). In addition, `plugins/orca/worker.mjs` stops the reopener pass and the mailroom one after the other instead of at the same time, and `plugins/orca/README.md` does not say how to start the worker again after `orca plugin restart`.

## What Changes

- Update `message-delivery` (`One mailroom per identity`): when a mailroom stops or loses its lease while an inbox or directory pull is waiting on Google, for an access token, or between retry attempts, it ends that pull at once without reporting an error; any error other than that ended pull is still reported. A stop lets a publish under way (a notice or a card) finish within the time the harness gives the process to stop. What is not stored yet stays unacknowledged, as today.
- Update `docs/design.md` (pull loop, stop paragraph, and the Orca row's note on `orca plugin restart`) and `plugins/orca/README.md` (two short sentences on `orca plugin restart`).

## Impact

- `core/pubsub.js`, `core/receive.js`, `core/directory.js`, `core/mailroom.js`, and the built copies in `plugins/*/core/`.
- `plugins/orca/worker.mjs` and `plugins/orca/README.md`.
- `docs/design.md`.
- No change to `plugins/orca/orca-plugin.json`, permissions, wire format, or the database schema.
