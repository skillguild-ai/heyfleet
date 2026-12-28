## Why

In the Heyfleet panel, a mailbox row names the chat that holds a name. In Codex, GitHub Copilot and Orca, a press on that row opens the chat. In Antigravity it does nothing: the row shows only the chat's id and since when it holds the name, and the user finds the chat by hand. The maintainer decided on 2026-12-27 that Antigravity gets this press in a later version than 0.6.0, and on 2026-12-28 that it is built now. The Claude app stays as it is.

Antigravity's own sidebar links each chat to a local address of the app, `http://127.0.0.1:<port>/c/<chat id>` [seen 2026-12-27]. The port is chosen anew at each start of the app: it was 54208 before the one restart that was seen and 50944 after it. The app writes that port into a file of its own, `~/.gemini/antigravity/daemon/hub_<port>.json`, at each start [read 2026-12-28].

## What Changes

- In Antigravity, a press on a held mailbox row opens that chat in the app. At the moment of the press, Heyfleet reads the app's current port from the app's own file, builds the chat's local address, and the panel page asks Antigravity to open it, by the means that the app gives a plugin's page for a link.
- Heyfleet finds the address only from the app's own file, and sends no request to the app for it.
- Where the chat cannot be opened (the app's current address is not found, or the app does not take the link), the row says so, and nothing else changes.
- The press stays switched off until a live check in the Antigravity app has seen it open the right chat, also after the app started again, as for the other apps.
- Requirement "The panel of an app" of chat-views says that a row that cannot open its chat says so, and that Antigravity finds the address only from its own file.

## Impact

- `core/panel.js` (Antigravity's address and the page's press), `core/tools.js` (the press of a row whose address is found at the press), the Antigravity tool server (`plugins/antigravity/scripts/server.js`); `npm run build` copies `core/` into each plugin.
- `docs/design.md` (the Antigravity row of the table of the press, and the result of the live check) and `plugins/antigravity/README.md` ("What it uses of Antigravity").
- Nothing is kept or sent that was not kept or sent before: no new file, no new row in the store, nothing new to Google. The plugin reads one more file of the app, takes from it only the port and the process number, and keeps nothing of it.
- Codex, GitHub Copilot, Orca and Claude Code do not change.
