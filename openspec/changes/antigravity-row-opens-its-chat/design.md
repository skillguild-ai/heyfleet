## What Antigravity gives

- **The link of a chat.** The app's own sidebar links each conversation to `http://127.0.0.1:<port>/c/<chat id>`, with the chat id that Heyfleet records and shows [seen in the app, 2026-12-27]. The app's main window is a page that its language server serves on that same loopback port: the window opens `http://127.0.0.1:<port>/`, where the port is the language server's (the app's `dist/main.js`, `resolveLocalHubEntryUrl`, and `dist/constants.js`, `WINDOW_ORIGIN = 'http://127.0.0.1'`, read in Antigravity 2.43.1 on 2026-12-28). `/c/$cascadeId` is a route of that page [read in the app's code cache, 2026-12-28].
- **The port changes.** The app starts its language server with `--http_server_port 0`, so the system picks a free port at each start [read in the process list, 2026-12-28]. At the one restart seen, it went from 54208 to 50944 [seen 2026-12-27].
- **The app writes the port down.** At each start the app writes `~/.gemini/antigravity/daemon/hub_<port>.json`, with the keys `pid`, `httpPort`, `httpsPort`, `lsVersion`, `csrfToken` and `subclientType` [read 2026-12-28: one such file, `hub_50944.json`, `httpPort` 50944, `pid` that of the running `language_server`, which listens on 127.0.0.1:50944]. The file name and `httpPort` give the same port as the sidebar link after the restart of 2026-12-27.
- **A page opens a link through the app.** A plugin's page (an MCP App view) may not open a window or navigate away; it opens a link by asking the app with the MCP Apps request `ui/open-link` (the app's `dist/mcpAppViews.js`, `configureMcpAppViewGuest`: "apps open links through the host, `ui/open-link`", read 2026-12-28). Whether the app opens a link to its own page inside its window, or hands it to the default web browser, was not found in the code [open]: the live check decides it (task 4).
- **What is not used.** The sidecar's environment has `ANTIGRAVITY_LS_ADDRESS`, but the tool server, which answers the panel, does not have it [tested 2026-12-19], and whether its port is the window's port was not seen: the language server listens on two loopback ports. The app's URL scheme `antigravity://` is known only for `antigravity://open?prompt=…` [read 2026-12-28]; no path for opening a chat was found.

## How it works

- **Finding the address at the press.** The page's press on a held row calls `panel_change` with `open`, as in the other apps. In Antigravity the tool server looks up the chat that holds the name now, then reads the files `hub_<port>.json` in the app's `daemon` folder, and takes a file whose `httpPort` is a whole number from 1 to 65535 equal to the port in its name, and whose `pid` names a process that runs (signal 0; nothing is sent to it). Of several, it takes the newest. It answers with the link `http://127.0.0.1:<port>/c/<chat id>` for a chat id of letters, digits and dashes only. It reads nothing else of the file, keeps nothing of it, and writes it nowhere.
- **The page asks the app.** The page asks Antigravity with `ui/open-link` and that link. When the app answers with an error, or no link was given, the row says that the chat cannot be opened from the panel now, with the reason in a few words.
- **At the draw.** `panel_state` does the same look-up for each held row, so a row whose address is not found says so before any press. A row whose address is found has the press.
- **After a restart.** The look-up runs at every draw and every press, so a page drawn after the app started again uses the new port. A page from before the restart is gone with the app's window.
- **The switch.** `PANEL_PRESS_ON.antigravity` stays off, and the rows stay as today (the chat's id and since when, no press), until the live check (task 4) has seen a press open the right chat, also after a restart. It is turned on in the same pull request after that check.

## Decisions

Each decision says what, why, its drawback, what else was possible, the date, and who decided.

### 1. Antigravity gets a press that opens the chat from a row (maintainer, 2026-12-27 and 2026-12-28)

A press on a held mailbox row opens that chat in Antigravity, as in Codex, GitHub Copilot and Orca. The Claude app stays as it is.

- Why: the user should not have to find the chat by hand.
- Drawback: it depends on a local address of the app that its maker does not describe, and that can change with an update of the app.
- What else was possible: leaving the rows as plain text, as in 0.6.0.

### 2. The port comes from the app's own file `hub_<port>.json`, at each draw and press (AI, 2026-12-28)

- Why: the app writes it at each start, it names the port of the app's window, and every Heyfleet process of the app can read it, the tool server included. Reading it at each draw and press follows each restart without any step of the user, and sends nothing to the app.
- Drawback: the file is not described by Google, and its name, place or keys can change with an update; then the row says that the chat cannot be opened. The file also holds the app's local token, which the plugin reads into memory with the rest of the file and drops at once. A process number that the system gave to another program after a crash of the app could make a stale file look current; then the link names a port where the app no longer is, and the app or the browser says so.
- What else was possible: the sidecar's `ANTIGRAVITY_LS_ADDRESS`, written by the sidecar into Heyfleet's own folder (one more file kept, and its port was not seen to be the window's); asking the language server which port it has, or whether the chat exists (a request to the app's local server, which this change avoids: the plugin asks that server only before it wakes a chat); the process list (`ps`), which gives the process but not its port; a port found by the panel's page from the app's own address (a page in the app has no way to read it).

### 3. The page opens the link with `ui/open-link`; the plugin starts no program for it (AI, 2026-12-28)

- Why: it is the way that the app gives a plugin's page to open a link, and it keeps the app in charge of where the link goes. A program that the plugin starts (`/usr/bin/open`) would give an `http` link to the default web browser, not to the app.
- Drawback: if the app hands such a link to the browser, the press does not open the chat in the app; then the switch stays off, and the maintainer is asked again (task 4.4).
- What else was possible: the `antigravity://` scheme (no path that opens a chat was found); driving the app's window (excluded: the plugin never controls the app from outside).

### 4. A row that cannot open its chat says so (AI, 2026-12-28, from the maintainer's issue text "Where the chat cannot be opened, the row says so")

- Why: a press that does nothing without a word looks broken.
- Drawback: a chat that was deleted or archived in the app is not known to the plugin before the press, since finding that out would need a request to the app; the app's own page then says that the chat is not there.
- What else was possible: hiding the press on such a row (the user would not know why).
