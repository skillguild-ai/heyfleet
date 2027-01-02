## Why

Orca 1.4.330 draws the page of a plugin only in chats that run Claude Code or Codex. In a chat that runs Antigravity it draws none [code, 2027-01-02]. Since 2027-01-02, the page-only tools of the choice (`choice_state`, `choice_press`) refuse a call in such a chat, so that the model cannot record a press as the user's. But `inbox` and `show_choice` there still tell the agent about a choice below the call, which Orca never draws. The agent then waits for a press that cannot come, or tells its user to look for buttons that are not there.

The owner decided on 2027-01-02 that such a chat counts as an app that does not draw the choice, so that `inbox` and `show_choice` tell the agent to ask its user in words.

## What Changes

- In Orca, in a chat whose agent Orca names as another than Claude Code (`claude`) or Codex (`codex`), such as Antigravity, a job that waits gets the line of an app that does not draw the choice in the answer of `inbox`: ask the user in words whether to start, with at most one line on setting jobs from this friend to start at once in the panel.
- In such a chat, `show_choice` shows no choice. It answers that no choice is drawn in this chat and that the agent asks its user in words.
- In a chat that runs Claude Code or Codex, and when Orca gives no clear answer which agent runs the chat, `inbox` and `show_choice` answer as today: the choice stays.
- `choice_state` and `choice_press` go on refusing in such a chat, as since 2027-01-02. The list of tools stays the same in every chat.
- The other four apps do not change.
- New requirement "An Orca chat whose agent Orca draws no page for asks in words" of chat-views: in Orca, a chat of an agent other than Claude Code or Codex counts as an app that does not draw the choice ("Where each app shows the choice and the panel"), for `inbox` and `show_choice`.

## Impact

- `core/tools.js` (`inbox` and `show_choice` take whether the calling chat draws the choice), `plugins/orca/bin/server.js` (asks Orca which agent runs the chat for `inbox` and `show_choice`, as it already does for the two page-only tools); `npm run build` copies `core/` into each plugin.
- `docs/design.md` (the Orca row of the table of the choice and the decision of 2027-01-02, whose open question this settles), `README.md` (the Orca row of its table of the choice) and `plugins/orca/README.md` (Jobs).
- Nothing new is kept, sent or spent. No change to the wire format, the store, the log lines, the pages or the list of tools.
