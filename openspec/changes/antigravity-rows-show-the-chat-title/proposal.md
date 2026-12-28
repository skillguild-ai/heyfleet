## Why

In the Heyfleet panel, a mailbox row names the chat that holds a name. In Codex, GitHub Copilot and Orca, a press on that row opens the chat. In Antigravity it does nothing, and the row shows only the chat's id and since when it holds the name, an id that the user does not see anywhere in the app. The maintainer decided on 2026-12-27 that Antigravity should get a way to reach the chat from a row.

Two probes in the app on 2026-12-28 found no way to open a chat from a plugin's page. A link to the chat's local address went to the web browser and showed an empty page there, and the app refused a link of its own scheme `antigravity://` (design.md, "The probes"). So, as the maintainer decided on 2026-12-28, the row shows the chat's title instead: the name under which the user sees the chat in the app's own sidebar. The same day the maintainer decided that the rows of the Claude app stay as they are.

## What Changes

- In Antigravity's panel, a mailbox row that a chat holds shows that chat's title, as the app's sidebar shows it, besides its id and since when it holds the name.
- The title comes from the app's own file on this computer. Heyfleet reads only the titles of the chats that hold a name, opens the file so that it cannot change it, and keeps, logs and sends nothing of it. It reads nothing else of the file, which also holds a short summary of each chat's text.
- Where the title cannot be found (no such file, a file that cannot be read now or has another shape, no title for that chat), the row says that no title was found, and shows the id and the time as today.
- A row in Antigravity still has no press.
- The Claude app does not change.
- Requirement "The panel of an app" of chat-views: Antigravity's panel shows a chat's title too, from the app's own file, read as above; a row whose title is not found says so.

## Impact

- New `core/antigravity-titles.js` (reading the titles), `core/tools.js` (the titles go only into the page-only tools `panel_state` and `panel_change`, not into the agent's tools such as `friends` `mailboxes`), `core/panel.js` (the page shows a row's title, or that none was found), `plugins/antigravity/scripts/server.js` (passes the reader); `npm run build` copies `core/` into each plugin.
- `docs/design.md` (the Antigravity row of the table of the panel, the probes of 2026-12-28 and their results), `plugins/antigravity/README.md` ("Panel", "What it uses of Antigravity"), `PRIVACY.md` (what is read on this computer), and the other texts listed in the pull request.
- Nothing new is kept or sent: no title is saved, no new row in the store, nothing new to Google. Heyfleet writes no file of its own for it; when it reads a file in write-ahead-log mode, SQLite itself may create or update the usual working files of that database (`-shm`, `-wal`), which the app uses too; that is SQLite's bookkeeping, and Heyfleet writes no title into them. The page text changes for every app; only Antigravity's rows carry a title.
- Codex, GitHub Copilot, Orca and Claude Code show what they show today.
