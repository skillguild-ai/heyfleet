## What the app does to a tool server

The Codex app gives each loaded chat its own MCP servers, so each loaded chat with the plugin has a Heyfleet tool server. The app drops a chat that is not on screen and has had no activity for 3 hours, and Codex unloads it 60 seconds later (`thread_unload_delay_secs`), which ends that chat's MCP servers ("unloading releases the thread's MCP connections", Codex's documentation). The 3 hours are fixed in the app's code. In the logs of one computer this happened 20 times in nine days, and twice the last chat with the plugin was unloaded while the app stayed open, so that no mailroom ran for hours.

## How it works

- `plugins/codex/scripts/mailroom.js` is the background process. It runs core's mailroom (`startMailroom`) and the plugin's waker (`startWaker` in `waker.js`) on the store of the `codex` identity, as the tool server did, with the app's own `codex` for `codex queue` and the opener of `opener.js`. It is the same pattern as the Orca plugin's `bin/mailroom.js` and Antigravity's sidecar, which also run a mailroom outside the tool servers.
- It is started as `node scripts/mailroom.js --app-server <pid>`, by the tool server, with the tool server's own Node and environment. `<pid>` is the tool server's parent, the app's `codex app-server`.
- It checks the gate again before it opens anything: no `ORCA_` variable other than the launch variables, and the executable of `<pid>` lies inside `ChatGPT.app/Contents/`. Not set up: it ends.
- One process per identity: the `state` row `codex-mailroom-process` holds `{pid, token, version, appServer, at}`. The process claims it in one `BEGIN IMMEDIATE` transaction when there is no row or the row's `at` is 45 s or more away from now, and renews `at` every 15 s while the row is still its own. A process that cannot claim it ends at once, before it starts a mailroom. One that finds the row taken by another at a renewal stops and ends. It deletes the row when it ends, if it is still its own.
- The end: every 2 s it asks whether `<pid>` still runs (signal 0); every 30 s it also asks `ps` for that process's executable and start time, which must be the ones it saw at its start, so a reused pid does not keep it running. When `<pid>` is gone, and on `SIGTERM`, `SIGINT` or `SIGHUP`, it stops the waker (a `codex queue` in flight is killed with `SIGKILL`, an uncertain outcome), stops the mailroom, which releases the lease, deletes its row, closes the store and exits 0, waiting at most 5 s for a pull in flight.
- The tool servers: unchanged as standbys under the lease. Each tool server that is on and set up looks at its start, and then every 60 s, whether the row is current. When it is not, it starts the process. Only `main()` gives the tool server the function that starts it, so no test can start a real one by leaving it out.

## Decisions

Each decision says what, why, its drawback, what else was possible, the date, and who decided.

### 1. The Codex mailroom runs in one background process with the app's lifetime (maintainer, 2026-12-27)

One Heyfleet process of the plugin runs the mailroom and the waker for as long as the app's `codex app-server` runs, also with no chat loaded, and ends with it. A tool server that is on starts it.

- Why: the tool server ends when the app unloads its chat, which happens after 3 hours off screen; then no mailroom ran while the app was open.
- Drawback: a Heyfleet process now runs for the whole run of the app, also when no chat uses it, and pulls from Google all that time. The cost estimate already counts apps that are open day and night.
- Dropped: raising `thread_unload_delay_secs` in the user's Codex settings (it changes the user's settings and keeps the MCP servers of every chat ever opened); keeping a chat loaded by opening it every few hours (the spec lets the mailroom open a chat only for a line that waits); a login item or `launchd` agent (it needs an install step and outlives the app); a Codex app schedule (it starts a turn, not a process).

### 2. Started detached by the tool server, with no output (AI, 2026-12-27)

The tool server starts the process with `spawn(process.execPath, …, { detached: true, stdio: 'ignore' })` and lets it go (`unref`). It has its own session, so the end of the tool server, or of its process group, does not end it.

- Why: the same Node 26 that `run-node.sh` found, and the same environment that the gate checked.
- Drawback: its log lines (problems, wakes that did not work) are written nowhere. `heyfleet doctor` still shows whether the mailroom runs and whether the login failed, from the store.
- Dropped: a log file (a new file kept on the computer, which was not agreed); the tool server's standard error (Codex reads that pipe for the chat, which is gone after the unload, and a write to a closed pipe ends the process).

### 3. One process per identity, by a row in the store (AI, 2026-12-27)

The row `codex-mailroom-process` in `state`, claimed in one transaction, with a heartbeat of 15 s that counts as gone after 45 s, the same times as the lease.

- Why: the lease alone keeps one mailroom, but a second process would wait as a standby with nothing to do for the whole run of the app. A row in the store is atomic between processes, and survives no crash: a row whose heartbeat stopped counts as gone.
- Drawback: after a Mac's sleep longer than 45 s, a tool server may start a second process before the first renews its row; then the one whose row is not in the store any more ends at its next renewal.
- Dropped: a pid file (stale files and reused pids need the same heartbeat); an operating-system lock (Node has none for files).

### 4. It ends when its `codex app-server` is gone (AI, 2026-12-27)

A look every 2 s with signal 0, and every 30 s the executable and start time from `ps`.

- Why: the app ends its `codex app-server` when it quits, and the process belongs to that one. The start time keeps a reused pid from keeping old code alive after the app is started again.
- Drawback: up to 2 s after the app quits, and up to 5 s more for a pull in flight, the process still runs.
- Dropped: watching the ChatGPT app itself (the app-server is the one that runs the tools and `codex queue`); a pipe from the tool server (it ends with the chat, which is the problem being solved).

### 5. Tool servers stay standbys and start the process again (AI, 2026-12-27)

A tool server keeps its own mailroom runner under the lease, as before, and looks every 60 s whether the process runs.

- Why: when the process crashes, a tool server takes over within a minute, as before, and a new process follows within two minutes, so the mailroom does not stay in a chat that the app will unload.
- Drawback: the first tool server of a run usually wins the lease before the process starts. When the app unloads that chat abruptly, the lease is taken over by the process only after its heartbeat runs out, up to about a minute; the notices wait in Google meanwhile. A process that crashes at once is started again once a minute by each tool server.
- Dropped: a tool server that gives the lease to the process (it needs a change of core's tool server and of how its tools reach the mailroom).

### 6. A plugin update reaches the mailroom at the next start of the app (AI, 2026-12-27)

A newer tool server that finds the row of an older process current starts nothing. The older process runs on until its `codex app-server` ends.

- Why: there is never a second process or a second mailroom, and an older process cannot outlive its app-server (decision 4). The older process has its code loaded at start and reads no file of its version later. Mixed versions of tool servers and mailroom under one lease were already possible before this change.
- Drawback: until the app is started again, the waker of the older version wakes the chats.
- Dropped: stopping the older process from the newer tool server (a signal to a pid that may have been reused).
