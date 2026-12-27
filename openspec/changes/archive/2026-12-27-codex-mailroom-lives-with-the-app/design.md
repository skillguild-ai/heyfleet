## What the app does to a tool server

The Codex app gives each loaded chat its own MCP servers, so each loaded chat with the plugin has a Heyfleet tool server. The app drops a chat that is not on screen and has had no activity for 3 hours, and Codex unloads it 60 seconds later (`thread_unload_delay_secs`), which ends that chat's MCP servers ("unloading releases the thread's MCP connections", Codex's documentation). The 3 hours are fixed in the app's code. In the logs of one computer this happened 20 times in nine days, and twice the last chat with the plugin was unloaded while the app stayed open, so that no mailroom ran for hours.

## How it works

- `plugins/codex/scripts/mailroom.js` is the background process. It runs core's mailroom (`startMailroom`) and the plugin's waker (`startWaker` in `waker.js`) on the store of the `codex` identity, as the tool server did, with the app's own `codex` for `codex queue` and the opener of `opener.js`. It is the same pattern as the Orca plugin's `bin/mailroom.js` and Antigravity's sidecar, which also run a mailroom outside the tool servers.
- It is started as `node scripts/mailroom.js --app-server <pid>`, by the tool server, with the tool server's own Node and environment. `<pid>` is the tool server's parent, the app's `codex app-server`.
- One process per identity, asked for by a tool server: the `state` row `codex-mailroom-process` holds `{token, at}` and nothing else. The tool server claims it in one `BEGIN IMMEDIATE` transaction when there is no row or the row's `at` is 45 s or more away from now, with a new random token, and hands the token to the process in its environment (`HEYFLEET_CODEX_MAILROOM_TOKEN`, which the process takes out at once). Two tool servers that start at once claim it one after the other, so only one starts a process.
- Before it opens anything of Heyfleet, the process checks: no `ORCA_` variable other than the launch variables, a token, and `<pid>` is the app's own bundled `codex app-server`: its executable is the codex bundled in `ChatGPT.app/Contents/Resources/codex-cli/`, its arguments hold the word `app-server`, and `ps` gives its start time. Then it renews the row only when the row still holds its token and is current; else it ends at once and writes nothing. So the script run by hand, or for another helper of the app, does nothing. Not set up: it ends. It renews `at` every 15 s while the row holds its token; one that finds another token stops. It deletes the row when it ends. After a crash the token and the time stay until the next claim replaces them.
- The end: every 2 s it asks whether `<pid>` still runs (signal 0); every 30 s it also asks `ps` for that process's executable, arguments and start time, which must be those of its start, so a reused pid does not keep it running. A look that `ps` cannot answer is tried again 2 s later, and three in a row end the process. When `<pid>` is gone, and on `SIGTERM`, `SIGINT` or `SIGHUP`, it stops the waker (a `codex queue` in flight is killed with `SIGKILL`, an uncertain outcome), stops the mailroom, which releases the lease, deletes its row, closes the store and exits 0, waiting at most 5 s for a pull in flight.
- The lines that the app's log is promised: the process cannot write to the app's log, so for a failed or uncertain wake, and for a chat it could not open, it writes one `state` row `codex-untold:<message>:<chat>` per notice, holding only the kind of the outcome and its time (`plugins/codex/scripts/untold.js`). Each Codex tool server that runs writes these lines to its own standard error, which the app keeps in its log, at its start and every 5 s while its input is open: in one `BEGIN IMMEDIATE` transaction, one line for the rows of one chat, kind and time, with the same text as the waker's, and it deletes those rows right after the write. A write that fails leaves the rows for the next one; two tool servers take the transaction one after the other, so a line is written once. A row 7 days old is deleted with no line.
- The tool servers: standbys under the lease. Each tool server that is on and set up claims the row and starts the process at its start, before core's mailroom runner can take the lease, and then every 60 s when the row is missing or stale. A start that fails, and a child that ends while the tool server runs, give the row back at once. While the row is current, the tool server's runner takes no lease, and one that holds it gives it up within 15 s (the new `standby` option of core's `startMailroom`). When the row goes stale, 45 s after the process stopped renewing it, a tool server takes the lease as any standby. Only `main()` gives the tool server the function that starts the process, so no test can start a real one by leaving it out.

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
- Drawback: its log lines are written nowhere by itself. The lines that the requirements promise for a wake or an opening are kept in the store until a tool server writes them (decision 8); its other lines, such as an error of Google's, are not kept. `heyfleet doctor` still shows whether the mailroom runs and whether the login failed, from the store.
- Dropped: a log file (a new file kept on the computer, which was not agreed); the tool server's standard error (Codex reads that pipe for the chat, which is gone after the unload, and a write to a closed pipe ends the process).

### 3. One process per identity, by a row in the store that the tool server claims (AI, 2026-12-27; changed after the review the same day)

The row `codex-mailroom-process` in `state`, `{token, at}` only, claimed by the tool server in one transaction, with a heartbeat of 15 s that counts as gone after 45 s, the same times as the lease. The first version let the process claim it and kept the process's pid, the app-server's pid and the plugin's version too; the review found that these stayed in the store after a crash and that the process could be run by hand.

- Why: the lease alone keeps one mailroom, but a second process would wait as a standby with nothing to do for the whole run of the app. A row in the store is atomic between processes, and survives no crash: a row whose heartbeat stopped counts as gone.
- Drawback: after a Mac's sleep longer than 45 s, a tool server may start a second process before the first renews its row; then the one whose token is not in the row any more ends at its next renewal. After a crash, a random token and a time stay in the store until the next claim.
- Dropped: a pid file (stale files and reused pids need the same heartbeat); an operating-system lock (Node has none for files).

### 4. It ends when its `codex app-server` is gone (AI, 2026-12-27)

A look every 2 s with signal 0, and every 30 s the executable, the arguments and the start time from `ps`. At the start the same look must show the app's bundled `codex app-server`, else the process does nothing.

- Why: the app ends its `codex app-server` when it quits, and the process belongs to that one. The start time keeps a reused pid from keeping old code alive after the app is started again. A first look that fails starts nothing, so the check of a reused pid is never switched off.
- Drawback: up to 2 s after the app quits, and up to 5 s more for a pull in flight, the process still runs.
- Dropped: watching the ChatGPT app itself (the app-server is the one that runs the tools and `codex queue`); a pipe from the tool server (it ends with the chat, which is the problem being solved).

### 5. Tool servers stay standbys, give the lease to the process, and start it again (AI, 2026-12-27; changed after the review the same day)

A tool server keeps its own mailroom runner under the lease, but as a standby while the process's row is current: it takes no lease then and gives up one that it holds within 15 s. It starts the process before its runner may take the lease, and looks every 60 s whether the process runs.

- Why: the requirement says that the process holds the mailroom and the tool servers are standbys. The first version let the first tool server win the lease, so the process waited until that chat was unloaded. When the process crashes, a tool server takes over within a minute, and a new process follows within two minutes, which the tool server then gives the lease to.
- Drawback: a small option in core's `startMailroom` (`standby`), unused by the other plugins. While a tool server gives the lease to a new process, up to 15 s pass with no mailroom; the notices wait in Google. A process that ends at once is started again once a minute, and the tool server holds the lease in between.
- Dropped: a tool server that waits a fixed time before its own runner starts (a guess at how long the process needs to start).

### 6. A plugin update reaches the mailroom at the next start of the app (AI, 2026-12-27)

A newer tool server that finds the row of an older process current starts nothing. The older process runs on until its `codex app-server` ends.

- Why: there is never a second process or a second mailroom, and an older process cannot outlive its app-server (decision 4). The older process has its code loaded at start and reads no file of its version later. Mixed versions of tool servers and mailroom under one lease were already possible before this change.
- Drawback: until the app is started again, the waker of the older version wakes the chats.
- Dropped: stopping the older process from the newer tool server (a signal to a pid that may have been reused).

### 7. The process runs only when a tool server asked for it, and only for the app's app-server (AI, 2026-12-27, after the review)

The token in the row, handed over in the environment, binds the start to the tool server that claimed the row. The look at `<pid>` asks for the bundled codex and the word `app-server` in its arguments, not only a path inside the app.

- Why: the review ran the script by hand against another helper inside the app's folder, and it took the lease with no tool server and no app-server. The gate of the tool server is not enough for a process that anybody can start.
- Drawback: a program that runs as the same user and copies the token out of the store can still start it; the same user can already read the store.
- Dropped: checking the process's own parent (it is gone once the tool server ends); the token in the arguments (other users' `ps` shows them).

### 8. The promised log lines wait in the store for the next tool server (maintainer, 2026-12-27)

For each notice and chat that a failed or uncertain wake, or a chat that could not be opened, is about, the process keeps one row with the kind of the outcome and its time. The next Codex tool server that runs writes the line, with the same text as before, to its own standard error, once, and deletes the row right after the write. A row that no tool server wrote is deleted after 7 days, with no line.

- Why: the requirements promise these lines in the app's log, and the background process has no way to the app's log; only a tool server's standard error reaches it. The store does not keep the outcome of a wake by itself, so it could not rebuild the line later.
- Drawback: a new kind of data is kept on the computer for a while: a message id, a chat id, a kind and a time, until a chat with Heyfleet runs, at most 7 days. The line comes late, at the next run of a tool server, not at the wake.
- Dropped: a log file of the process (a new file kept with no bound); dropping the promise of these lines; the tool server's standard error from the process (a pipe that is gone after the unload).
