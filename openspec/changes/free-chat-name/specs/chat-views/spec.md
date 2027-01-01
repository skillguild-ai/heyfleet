## ADDED Requirements

### Requirement: Freeing a held mailbox name from the panel

Across all five apps (shared MCP App panel for Codex, GitHub Copilot and Antigravity; Claude Code right-hand pane; Orca native sidebar panel), every held non-Orca-home mailbox row SHALL show a quiet `Free` button, never nested inside an open-chat control. Unheld rows and Orca `<bot>/home` rows SHALL NOT show it. Pressing `Free` SHALL send `action: 'free'` with `mailbox` and the shown `chat` id, refuse if another chat now holds it, refresh the panel, and show the result line.

#### Scenario: Quiet Free button on held rows across all three panel UIs

- **WHEN** the user opens the panel in Codex, GitHub Copilot, Antigravity, Claude Code, or Orca with a held non-Orca-home mailbox row (`kq/home` in the four non-Orca apps, or `kq/review` in Orca) and presses `Free`
- **THEN** the `Free` button SHALL be styled quietly like `Remove` and rendered as a sibling (not nested inside any open-chat button), SHALL call `panel_change` (or Orca worker `change`) with `action: 'free'`, `mailbox`, and the shown `chat` id without opening the chat, SHALL perform the same local release as `friends` `free`, SHALL refresh the panel state, and SHALL show the plain result line (including snapshot unread/open-job counts and new route if any were waiting) in the panel status area

#### Scenario: No Free button on unheld rows or Orca bot home rows

- **WHEN** the panel lists an unheld mailbox row (such as an unheld fallback or unread-only row) or an Orca bot's `<bot>/home` row
- **THEN** no `Free` button SHALL appear on that row, and a direct `panel_change` `free` call targeting an Orca `<bot>/home` (`orca-home:<bot>`) SHALL be refused with a plain explanation

#### Scenario: Stale panel click after mailbox was already freed

- **WHEN** a panel still displays `kq/home` held by chat 1 after another chat or panel already freed `kq/home`, and the user presses `Free`
- **THEN** nothing SHALL fail or be logged to `chats.log`, the panel SHALL refresh to show the current mailbox list, and the status area SHALL say plainly that no chat holds `kq/home`

#### Scenario: Stale panel click after another chat took the mailbox

- **WHEN** a panel displays `kq/home` held by chat 1, chat 2 takes `kq/home` via `whoami` before the user clicks, and the user then presses `Free` on that stale row (including when Claude Code returns a text-only MCP error copy without structured state)
- **THEN** `panel_change` SHALL check the shown `chat` id against the current holder inside the transaction, SHALL refuse without freeing chat 2, SHALL refresh the panel so chat 2 is shown holding `kq/home` (with Claude Code's mod requesting fresh `panel_state` whenever the refusal lacks structured state so chat 1 does not remain painted), and SHALL explain in the status area that another chat now holds it

## MODIFIED Requirements

### Requirement: The panel of an app

Each app SHALL have a panel for its own Heyfleet identity only, which shows and changes: who it is (the app, and whether Heyfleet is connected there), its address, a button that copies its friend code, a field to add a friend by its whole code, the list of friends, each with its app, its address and a switch for its jobs, "ask me each time" or "start at once", with the line beside the switch that "start at once" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time, a way to remove a friend, and the entries of "added you, not added by you yet" (identity-and-friends, "Those who added you are listed"), each with a button that adds it, and the mailboxes of this app on this computer. Every change in the panel SHALL match the agent's `friends` (`add`, `remove`, `jobs`, `free`) and record the same way.

The mailboxes SHALL be every name and chat name of this app on this computer that a chat holds, the fallback name with `home`, and every name and chat name for which a current unread message waits, a message for a name with no chat name counting as one for its `home`; each SHALL be listed once. For a mailbox that a chat holds, the row SHALL show that chat by its id in the app and when it took the name, and its main action SHALL be a press that opens that chat in the app; the press SHALL count more than anything the row shows. A mailbox that no chat holds now SHALL say so, and a press on it SHALL do nothing. The press SHALL open the chat by the app's own means, and SHALL be switched on for an app only after the live checks have seen it open the right chat there; until then, and in an app where no means is found, the row SHALL show the chat's id and when it took the name, and a press SHALL do nothing. No plugin SHALL read another app's files to describe a chat. Only the panels of Orca and Antigravity SHALL show a chat's title. Orca's panel SHALL show the `title` that Orca's own list of the bot's chats gives, which the plugin asks Orca for already. Antigravity's panel SHALL show, for each mailbox that a chat holds, the title under which the app lists that chat, read from the app's own file on this computer each time the panel is drawn: the plugin SHALL read only the titles of the chats that hold a name and nothing else of that file, SHALL open it so that it cannot change it, and SHALL keep, log and send nothing of it. Where Antigravity's title of a held chat cannot be found, the row SHALL say that no title was found, and SHALL still show the chat's id and when it took the name; the rest of the panel SHALL work as before. A row in Antigravity SHALL have no press. In Orca the rows SHALL be the same groups: the `home` of each Orca bot, held by its Home Chat and shown as that chat, whose id the panel takes from Orca's list, with no time, because a Home Chat holds its `home` by being the Home Chat; each named chat of an Orca bot; the fallback name, when no chat holds it; and each name that a current unread message waits for and no chat holds. The panel MAY free a held non-Orca-home name ("Freeing a held mailbox name from the panel"), and SHALL NOT take, give or move a name: that stays with `whoami` in that chat. The panel SHALL show the state that holds each time it is opened or drawn, and after each change. It SHALL show nothing of another app's identity. No step of the panel SHALL need a command that the user types.

#### Scenario: What the panel shows

- **WHEN** the user opens the panel of Codex, which has two friends and one entry under "added you, not added by you yet"
- **THEN** it SHALL show that it is Codex and connected, its address, the button to copy its friend code, the field to add a friend, both friends with their switch, and the entry with its add button

#### Scenario: The switch

- **WHEN** the user switches a friend from "ask me each time" to "start at once" in the panel
- **THEN** `friends` `list` in a chat of that app SHALL show `at-once` for it, as after the agent's `friends` `jobs`

#### Scenario: The line beside the switch

- **WHEN** the user looks at a friend's switch in the panel
- **THEN** the line beside "start at once" SHALL say the same as the line under the buttons of the choice

#### Scenario: Remove

- **WHEN** the user removes a friend in the panel
- **THEN** it SHALL be removed as by `friends` `remove`, and its record SHALL stay

#### Scenario: The mailboxes

- **WHEN** the user opens the panel of Codex, where chat 1 has held `kq/home` since 09:00, no chat holds the fallback `main`, a current unread message waits for `kq` with no chat name, and another for `qa/review`
- **THEN** the panel SHALL list `kq/home` once, with chat 1's id and 09:00, and `main/home` and `qa/review` each as held by no chat

#### Scenario: A press opens the chat

- **WHEN** the user presses the row of `kq/home`, which shows no title, only chat 1's id and 09:00, in an app where the live checks saw the press open the right chat
- **THEN** the app SHALL open chat 1

#### Scenario: A mailbox that no chat holds

- **WHEN** the user presses the row of `qa/review`, which no chat holds
- **THEN** nothing SHALL happen

#### Scenario: An app where no means was found

- **WHEN** the user presses the row of `kq/home` in an app where the live checks found no means to open a chat
- **THEN** nothing SHALL happen, and the row SHALL still show chat 1's id and 09:00

#### Scenario: Orca shows the title

- **WHEN** the user opens Orca's panel, and the Home Chat of the Orca bot `kq` has the title "Daily work" in Orca's list of the bot's chats
- **THEN** the row of `kq/home` SHALL show "Daily work", and a press, once switched on, SHALL open that Home Chat

#### Scenario: Antigravity shows the title

- **WHEN** the user opens Antigravity's panel, where chat 1 has held `kq/home` since 09:00, and the app lists chat 1 in its sidebar as "Release notes"
- **THEN** the row of `kq/home` SHALL show "Release notes", chat 1's id and 09:00, and a press on it SHALL do nothing

#### Scenario: Antigravity has no title for the chat

- **WHEN** the user opens Antigravity's panel, and the app's file with the titles is missing, cannot be read now, or has no title for chat 1
- **THEN** the row of `kq/home` SHALL say that no title was found, SHALL show chat 1's id and 09:00, and the rest of the panel SHALL be shown as before

#### Scenario: The agent's list has no title

- **WHEN** the agent in an Antigravity chat lists the mailboxes with `friends` `mailboxes`
- **THEN** each chat SHALL be named by its id, with no title

#### Scenario: A name is moved by the agent, not in the panel

- **WHEN** the user wants `kq/home` to go to another chat
- **THEN** the panel SHALL offer no control for it, and the user SHALL tell the agent in that chat, which calls `whoami` with `kq`

#### Scenario: Changed by the agent while the panel is open

- **WHEN** the agent sets a friend to `ask` while the panel is open, and the user then looks at the panel or opens it again
- **THEN** the panel SHALL show `ask` for it after its next refresh
