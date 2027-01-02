## The probes of 2026-12-28

Before this change, two probes looked for a way to open a chat from a mailbox row. Each used a throwaway test plugin with a name of its own, in the desktop app on one Mac, with links only to a test chat of the person who ran it; each plugin was removed afterwards, and the app's plugin folders were compared with their state before.

### Antigravity 2.43.1

- **The link of a chat.** The app's sidebar links each conversation to `http://127.0.0.1:<port>/c/<chat id>`. The port is that of the app's language server, which the app starts with `--http_server_port 0`, so it changes at each start (54208 before a restart seen on 2026-12-27, 50944 after it). The app writes it into the name of its own file `~/.gemini/antigravity/daemon/hub_<port>.json`. The port was found without opening that file, which also holds the app's local token: from the file's name, matched with the ports on which the parent of the plugin's tool server, the app's language server, listens [tested 2026-12-28].
- **A page opens a link only through the app** (`ui/open-link`; the app's `dist/mcpAppViews.js`, read 2026-12-28; the app gives a page the host capability `openLinks`).
- **Try 1:** `ui/open-link` with `http://127.0.0.1:<port>/c/<chat id>`. The app answered success, and handed the link to the default web browser: a new browser tab opened at that address and showed an empty page; the app's window did not change [tested 2026-12-28].
- **Try 2:** `ui/open-link` with `antigravity://c/<chat id>`, by the pattern of the app's own `antigravity://customizations/marketplaces` (Google's documentation of plugins) and its route `/customizations/marketplaces`. The app refused it (`isError`), and nothing opened [tested 2026-12-28].
- No other way was found that does not drive the app from outside, which the plugin never does.

### The Claude desktop app 20.3155.2

A throwaway mod plugin, installed only for a test folder, showed links to a test chat in its pane.

1. The chat's `claude://code/continue?session=<local id>` link: drawn as plain text; a press did nothing [tested 2026-12-28], as in the live check of 2026-12-27.
2. An `https` link that the app takes to a chat: none exists. The app registers only the scheme `claude://` (its Info.plist); the only web domain that it claims is `webcredentials:claude.ai`, for passwords and passkeys, with no `applinks`, so the system hands it no `https` link; its code holds no `https` address of a local session [read 2026-12-28].
3. A `file://` page that forwards to the `claude://` link: drawn as plain text; a press did nothing [tested 2026-12-28]. The mods reference lets a link be pressed in the desktop app only when it is `https`, or `http` to `localhost` (code.claude.com/docs/en/plugins/mods, read 2026-12-28).
4. A page on `http://localhost:<port>` of a throwaway server that forwards to the `claude://` link: drawn as a link. A press opened a new tab in the default browser, the browser asked "Open Claude? http://localhost:<port> wants to open this application" (with a box to always allow it), and after "Open Claude" the app showed the right chat. The tab stayed open [tested 2026-12-28]. In Heyfleet this would need a local web server of its own, which the requirement "No card, no window and no web page" rules out.

## How it works

- **The file.** `~/.gemini/antigravity/conversation_summaries.db`, an SQLite file of the app, has the table `conversation_summaries` with the columns `conversation_id` and `title`, among others; `title` is the name under which the app's sidebar lists the chat [read 2026-12-28]. Google does not describe this file.
- **The read.** At each read of the panel (`panel_state`) in Antigravity, the tool server opens that file read-only (`node:sqlite`, `readOnly: true`, with no wait for a lock), reads `title` for each chat id that holds a name, with one prepared `SELECT title AS title FROM main.conversation_summaries WHERE conversation_id = ?` (the alias gives the same key whatever the spelling of the declared column), and closes it. It reads no other column and no other table: in the same read transaction it first checks that `conversation_summaries` is an ordinary table whose `conversation_id` and `title` are ordinary stored columns (`sqlite_schema`, `PRAGMA table_xinfo`), so that a view or a generated column of that name cannot hand it other text. Another shape gives no title. Integers are read as BigInt, so a value that is not text, such as an integer too large for JavaScript, gives no title for that row only. A title is kept only for that answer: nothing of it is stored, logged or sent.
- **A title that cannot be found.** No file, a file that cannot be opened or read now (locked, damaged, of another shape: no such table or column, a view, a virtual table, a generated column), no row for the chat, an empty title, or a title that is not text: the row gets no title, and the page says "no title found" beside the id. Nothing of this stops the panel.
- **A title as shown.** Hidden characters are removed as for every text (`cleanText`'s set), a line break becomes a space, and a title longer than 200 characters is cut there with "…". The page shows it as text.
- **Where.** Only in the page-only tools, and so only in the panel page: `panel_state` carries the titles in its JSON text and in its structured content; `panel_change` carries them only in its structured content, in `state`, the new state after the action, while its text is the action's result; both tools are marked for the page only (`core/panel.js`). The live check below had only the agent's own account that the app does not offer them to the agent; the app's own list of the tools that it offers the model, read in the Antigravity desktop app 2.43.1, held neither of them [seen 2027-01-02]. The tools that the agent calls carry no title: `friends` `mailboxes` keeps each chat by its id and with no title, as the requirement says.
- **No press.** `PANEL_PRESS_ON` stays without Antigravity; a row has no press, as before.

## Live check of 2026-12-28

In the Antigravity desktop app 2.43.1, with a test build of this change in the app's plugin folder only, from 08:10 to 08:20, then the published release put back (the same files as the release, version 0.6.0). Three new test chats were made for it; no other chat was used.

- Each held row of the panel showed the title that the app's sidebar shows for that chat, for every chat that held a name [tested 2026-12-28].
- A test chat renamed in the app to a title of 217 characters showed its first 199 and "…", wrapped over several lines; the sidebar cuts it shorter on its own [tested 2026-12-28].
- After a rename, the next draw showed the new title. The draw is the one that the panel's Refresh button makes: a panel opened again from the app's sidebar keeps the state it last drew [tested 2026-12-28].
- A held chat with no title could not be made in the app: each chat takes its title from its first message, a blank rename is refused and the old title stays, and an archived chat keeps its title. "No title found" is checked by the tests only [tested 2026-12-28].
- Asked for its Heyfleet tools, the agent named `friends`, `inbox`, `log`, `open_panel`, `send`, `show_choice` and `whoami`, and said that none of `panel_state`, `panel_change`, `choice_state` and `choice_press` was among them. This is the model's own account, not a look at the list that the app gives it [tested 2026-12-28].
- After the release was put back, the panel showed its rows without titles again.

## Decisions

Each decision says what, why, its drawback, what else was possible, the date, and who decided.

### 1. Antigravity's rows show the chat's title (maintainer, 2026-12-28)

A held mailbox row in Antigravity's panel shows the chat's title from the app's own file, besides its id and since when it holds the name, and has no press.

- Why: the probes found no way to open a chat from a page; the title lets the user find the chat in the app's sidebar by the name that it shows there.
- Drawback: the user still opens the chat by hand. The file is not described by Google, and an update of the app can move or change it; then the rows say that no title was found.
- What else was possible: leaving the rows as they are and closing the request (the maintainer's other option); a press that opens the chat's local address (it opens an empty browser tab, try 1).

### 2. The Claude app stays as it is (maintainer, 2026-12-28)

A held mailbox row in the Claude app's panel shows the chat that holds the name and since when, and has no press, as since decision 79 of the change `hand-over-jobs-with-trust-per-friend`.

- Why: of the four tries, only a page on `localhost` reached the chat, and only through a browser tab and a question of the browser; that would need a local web server of Heyfleet.
- Drawback: the user finds the chat by hand.
- What else was possible: that local page, with its server, its tab and its question.

### 3. The file is opened read-only, without waiting, once per read of the panel (AI, 2026-12-28)

- Why: a read-only open cannot change the app's data; with no wait for a lock, a draw of the panel never hangs on the app; one open per read follows a renamed chat at the next draw.
- Drawback: while the app holds a lock that keeps readers out (rare: the file uses a write-ahead log, which lets readers in while the app writes), the rows say that no title was found until the next draw. A read-only open of such a file may still update its shared-memory index (`-shm`), as every reader does; the data is not touched.
- What else was possible: a copy of the file (a second copy of the chats' summaries on disk); keeping titles between draws (a stale title after a rename, and data kept); opening it with `immutable` (could read a half-written state).

### 4. Titles only in the panel, not in the agent's list (AI, 2026-12-28)

- Why: the requirement keeps the agent's `friends` `mailboxes` to ids; a title is for the user who looks at the panel.
- Drawback: an agent asked "which chat holds this name" answers with an id.
- What else was possible: the title in `friends` `mailboxes` too (a change of that requirement, and the chat's title would enter the agent's context).

### 5. No port lookup (AI, 2026-12-28)

The port lookup of the first draft of this change is not built: without a press, nothing needs the chat's local address.
