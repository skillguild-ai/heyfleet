## Why

The Google login of `gcloud` ran out during a night. The Orca mailroom wrote the same line into its log about 200 times in 2 hours, notices stood still, and nobody saw it (issue 173, from issue 171).

## What Changes

- Add a `message-delivery` requirement (`A Google login that ran out is shown`):
  - The mailroom that holds the lease counts the inbox pulls that get no Google token. The fifth in a row, with nothing working in between, starts the failure (about 15 seconds and more, because of the growing pauses). One stopped `gcloud` call, or a laptop whose network is not back yet after sleep, is no alarm.
  - The failure is one key, `login-failed`, in the store's `state` table, because the process that sees the failure is often not the one that answers the user's chat. The next request to Google that has a token removes it.
  - While the key is there, the answers of `send` and `inbox` carry one more sentence that says so and names `gcloud auth login`. `whoami` stays as it is.
  - The log gets one line when the failure starts and one when it ends. A try that gets no token is not logged any more.
  - In Orca, the plugin's status bar item shows it while it lasts. `statusBar.update` needs no capability (Orca's plugin reference, read on 2026-12-22), so the plugin asks for no new access.
- No text names the account or carries what `gcloud` printed.

Dropped: a hook hint, a desktop notification, a new file, command or option (not wanted for issue 173), and telling "offline" from "login ran out" (`gcloud` gives exit 1 for a failed refresh, and its text is never used).

## Impact

- `core/login.js` (new), `core/mailroom.js`, `core/tools.js`, `core/tool-server.js`, and the built copies under `plugins/*/core/`.
- `plugins/orca/bin/mailroom.js`, `plugins/orca/bin/copilot.js`, `plugins/orca/worker.mjs`, `plugins/antigravity/sidecars/mailroom/main.js`.
- `docs/design.md`, `README.md`, `plugins/orca/README.md`.
- No change to the wire format, the store's tables, `heyfleet doctor` (it checks the login itself, and its words fit), or `whoami`.
