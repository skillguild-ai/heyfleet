## Why

In the Codex app, the mailroom and the waker ran inside the plugin's tool server, one for each loaded chat. The app unloads a chat that is not on screen after 3 hours without activity, and Codex then ends that chat's tool servers. When the last chat with the plugin was unloaded, no mailroom ran while the app was still open: notices waited in Google and no chat was woken, against the scenario "Notice for an open Codex chat" and the requirement "Every notice wakes its chat". The 3 hours are fixed in the app, not a setting.

## What Changes

- One Heyfleet process of the plugin runs the Codex mailroom and the waker in the background, for as long as the app's `codex app-server` runs, also when no chat with the plugin is loaded.
- A tool server that is on (in the Codex app, not inside Orca, not in the standalone command line) starts it when none runs, at its start and once a minute after. It holds the existing lease, so there is still at most one mailroom. A second process ends at once.
- It ends by itself when that `codex app-server` has ended, and releases the lease. It listens on no network port and needs no step of the user.
- The tool servers stay standbys under the lease and keep serving the tools and the panel's chat opener.
- Requirement "Codex plugin in the Codex app" says where the mailroom runs, that only a tool server that asked starts the process and only for the app's own `codex app-server`, that the tool servers hold the lease only while no process runs, that the lines the process owes the app's log are written by the next tool server, and its queue-outcome rule and scenario name a stop of the mailroom's process instead of only the app closing the tool server. Requirement "One mailroom per identity" of message-delivery says that in Codex the tool servers take over from that process.

## Impact

- `plugins/codex/scripts/mailroom.js` and `untold.js` (new), `server.js` and `waker.js` in the same folder; in `core/`, `startMailroom` gets an option `standby` (no change when it is not given), which `core/tool-server.js` passes on with its store; `npm run build` copies both into each plugin.
- `docs/design.md` (the Codex row, the new section "The Codex mailroom process", "A Codex chat that is not loaded", "On each machine", "Dropped, and why") and `plugins/codex/README.md`.
- One new `state` key in the Codex store, `codex-mailroom-process`, which holds a random token and a time: deleted when the process ends, and after a crash kept until the next start replaces it. And `codex-untold:<message>:<chat>`, which holds only the kind of a wake outcome and its time until the next Codex tool server writes its line to the app's log, at most 7 days; `PRIVACY.md` gets a row for it. No change to the hooks, permissions, the wire format, the database schema or what is sent to Google.
- After the update the user trusts the two hooks again, as after every update of this plugin. A running older background process stays until the app's `codex app-server` ends.
