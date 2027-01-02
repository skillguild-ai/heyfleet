# chat-views Specification

## Purpose

Defines the views that each app draws by its own means: the choice of a job that waits, in the chat that got it, and the panel of each app for its own identity, with its friends, their setting for jobs and its mailboxes; where each app shows them, how a press is checked against the record, and that the buttons are a convenience, not a lock.

## Requirements

### Requirement: The choice in the chat that got a job

When a job waits for the user (message-delivery, "A job starts at once only when its sender is set to start at once"), the chat that got it SHALL show the user the choice of that job in its own record, below the agent's call of `show_choice` with the job's id: who sent it (the app, the computer, the address and the sender's Heyfleet version — `Heyfleet <version> (unverified)` when valid, `Heyfleet: no valid version received` when the arriving job had no valid attribute, or `Heyfleet version not recorded` when stored before this update; for display only, never governing trust or start behavior), the text of the job, and three buttons: "Start", "Do not" and "From now on always start". Under the buttons it SHALL say in one line that "From now on always start" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time. The choice SHALL stay in the chat's record. It SHALL NOT be a window or a card that pops up, and it SHALL NOT stand in the panel. A notice or a question that is no job SHALL get no choice, and a job from a friend that is `at-once` SHALL get none either.

A press SHALL do the same as the user's word:

- "Start" SHALL record the start of the job as allowed by a press of the user, with its time. Then Heyfleet SHALL give that chat one unread report that the user started the job and to read it again with `inbox` and its id, and that report SHALL wake the chat as a notice does.
- "Do not" SHALL end the job as refused, with the fixed result that the user said no, as `send` with `ends` would; the `end` SHALL go to the sender, and the record SHALL say that no start is recorded.
- "From now on always start" SHALL set the sender to `at-once` (identity-and-friends, "Each friend's jobs ask first or start at once") and start the job as "Start" does.

The user MAY answer in words in the chat instead, and that SHALL count the same: the agent records it as message-delivery says, and the choice then shows what was decided.

#### Scenario: A job from a friend that is not trusted yet

- **WHEN** `sam/desk/codex` running Heyfleet `0.7.0`, which is `ask` here, sends a job to a chat in an app that draws the choice, and the agent calls `show_choice` with its id
- **THEN** the chat's record SHALL show who sent it including `Heyfleet 0.7.0 (unverified)` (or `Heyfleet: no valid version received` when the arriving job carried no valid version), the text, the three buttons and the line under them, and no window SHALL pop up

#### Scenario: Start

- **WHEN** the user presses "Start"
- **THEN** the record of the job SHALL say that a press of the user allowed the start and when, and the chat SHALL be woken with the report that the user started it

#### Scenario: Do not

- **WHEN** the user presses "Do not"
- **THEN** the job SHALL end as refused, the sending chat SHALL be woken with that end, and both records SHALL say refused and that no start is recorded

#### Scenario: From now on always start

- **WHEN** the user presses "From now on always start"
- **THEN** the sender SHALL be `at-once` in `friends` `list` and in the panel, the job SHALL be started as by "Start", and the next job from any chat of that app SHALL start at once, regardless of whether the job carried a missing, replaced or high `heyfleet` version attribute

#### Scenario: In words

- **WHEN** the choice is shown, and the user writes "yes, start it" in the chat, and the agent records the start with `inbox` and `start`
- **THEN** the job SHALL be started as by a press, the record SHALL say that the start was allowed by the user's word, and the choice SHALL show that it was started

#### Scenario: A question

- **WHEN** a friend that is `ask` sends a question that is no job
- **THEN** no choice SHALL be shown, and the agent SHALL answer as usual

### Requirement: A press is checked against the record

Each time the choice is drawn, also after the app or the computer was started again, it SHALL ask Heyfleet's program for the state of its job and SHALL show it: buttons that can be pressed only while the job waits for the user, and otherwise what was decided, how and when. A press SHALL be checked against the record when it arrives: the first decision for a job SHALL count, whether by a press or by a word; a later press SHALL change nothing and SHALL show what holds. The page that an app reads for the choice SHALL be the same on every read, so that an app that reads it again finds no change; the state of the job SHALL come only from the program. A press SHALL count only for a job of the app that the chat runs in.

#### Scenario: An old page after a restart

- **WHEN** the user started a job by a press, the app is started again, and the user presses "Do not" on the old choice
- **THEN** the job SHALL stay started, nothing SHALL be sent, and the choice SHALL show that it was started and when

#### Scenario: Decided in words first

- **WHEN** the user said "do not" in words, the agent ended the job as refused, and the user then presses "Start"
- **THEN** the job SHALL stay refused, and the choice SHALL show it

#### Scenario: The same page text

- **WHEN** an app reads the page of the choice twice for the same job, before and after a press
- **THEN** it SHALL get the same page text both times

### Requirement: The panel of an app

Each app SHALL have a panel for its own Heyfleet identity only, which shows and changes: who it is (the app, and whether Heyfleet is connected there), its address, a button that copies its friend code, a field to add a friend by its whole code, the list of friends, each with its app, its address and a switch for its jobs, "ask me each time" or "start at once", with the line beside the switch that "start at once" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time, a way to remove a friend, and the entries of "added you, not added by you yet" (identity-and-friends, "Those who added you are listed"), each with a button that adds it, and the mailboxes of this app on this computer. Every change in the panel SHALL do exactly what the same change by the agent does (`friends` `add`, `remove` and `jobs`), and SHALL be recorded the same way.

The mailboxes SHALL be every name and chat name of this app on this computer that a chat holds, the fallback name with `home`, and every name and chat name for which a current unread message waits, a message for a name with no chat name counting as one for its `home`; each SHALL be listed once. For a mailbox that a chat holds, the row SHALL show that chat by its id in the app and when it took the name, and its main action SHALL be a press that opens that chat in the app; the press SHALL count more than anything the row shows. A mailbox that no chat holds now SHALL say so, and a press on it SHALL do nothing. The press SHALL open the chat by the app's own means, and SHALL be switched on for an app only after the live checks have seen it open the right chat there; until then, and in an app where no means is found, the row SHALL show the chat's id and when it took the name, and a press SHALL do nothing. No plugin SHALL read another app's files to describe a chat. Only the panels of Orca and Antigravity SHALL show a chat's title. Orca's panel SHALL show the `title` that Orca's own list of the bot's chats gives, which the plugin asks Orca for already. Antigravity's panel SHALL show, for each mailbox that a chat holds, the title under which the app lists that chat, read from the app's own file on this computer each time the panel is drawn: the plugin SHALL read only the titles of the chats that hold a name and nothing else of that file, SHALL open it so that it cannot change it, and SHALL keep, log and send nothing of it. Where Antigravity's title of a held chat cannot be found, the row SHALL say that no title was found, and SHALL still show the chat's id and when it took the name; the rest of the panel SHALL work as before. A row in Antigravity SHALL have no press. In Orca the rows SHALL be the same groups: the `home` of each Orca bot, held by its Home Chat and shown as that chat, whose id the panel takes from Orca's list, with no time, because a Home Chat holds its `home` by being the Home Chat; each named chat of an Orca bot; the fallback name, when no chat holds it; and each name that a current unread message waits for and no chat holds. The panel SHALL NOT take, give or move a name: the user tells the agent in the chat that is to hold it, and the agent uses `whoami` as today. The panel SHALL show the state that holds each time it is opened or drawn, and after each change. It SHALL show nothing of another app's identity. No step of the panel SHALL need a command that the user types.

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

### Requirement: Where each app shows the choice and the panel

The choice and the panel SHALL be drawn by each app's own means for a plugin, and SHALL be opened with no command that the user types:

- Claude Code, in the desktop app: the choice in the chat's record and the panel in a pane at the right, both drawn by the plugin's mod; the panel opens with a small button above the prompt.
- Codex in the ChatGPT app, and GitHub Copilot: the choice as a page in the chat's record; the panel as a page that the agent draws in the chat when the user asks for it, which the user can move to the side with the app's own control.
- Orca: the panel in Orca's right sidebar, opened with its icon there; the choice as a page in the chat of the Orca bot, below the agent's call of `show_choice`.
- Antigravity: the choice as a page in the chat's record, and the panel as a page in the app's side pane, by the means that its documentation describes.

Where an app does not draw the choice, which the live checks of this change find out for Orca and Antigravity, Heyfleet SHALL build nothing else for it: the answers of `inbox` in that app SHALL tell the agent to ask the user in words whether to start, with at most one line that jobs from this friend can be set to start at once in the panel. Where an app draws no panel, the agent SHALL show and change the same things by its tools when the user asks,; the mailboxes it lists with `friends` `mailboxes`, each chat by its id and with no title. Whether a press on a mailbox row opens the right chat, and by which means, SHALL be found out for each app by the live checks; where no means is found for an app, the row SHALL show the chat's id and when it took the name, and the maintainer SHALL be asked at the end of the live checks, as for an app that draws no panel.

In GitHub Copilot, when a page (the choice or the panel) calls Heyfleet and Copilot answers that Heyfleet's server is not connected, the page SHALL tell the user to send any message in the chat to start it again, SHALL let the user try the call again from the page, and SHALL NOT tell them to open a new chat. A press that fails so SHALL say that it was not recorded. The other apps' pages SHALL keep their texts. This answer also comes in a chat that is fine: when Copilot brings back a chat that it unloaded for being idle because its open page calls, it starts Heyfleet's server only at the chat's next turn.

#### Scenario: Claude Code

- **WHEN** a job waits in a Claude Code chat of the desktop app, and the user presses the small button above the prompt
- **THEN** the choice SHALL stand in the chat's record, and the panel SHALL open in a pane at the right

#### Scenario: Codex or Copilot

- **WHEN** the user of a Codex or Copilot chat says "open the Heyfleet panel"
- **THEN** the agent SHALL call `open_panel`, and the panel SHALL be drawn in the chat, from where the user can move it to the side

#### Scenario: A page in Copilot whose server is not connected

- **WHEN** the choice or the panel stands open in a GitHub Copilot chat that the app unloaded for being idle, and its call of Heyfleet gets Copilot's answer that the server is not connected
- **THEN** the page SHALL tell the user to send any message in the chat to start it again, SHALL let the user try again from the page, and SHALL NOT tell them to open a new chat

#### Scenario: Orca

- **WHEN** the user opens Heyfleet's icon in Orca's right sidebar
- **THEN** the panel of Orca's identity SHALL be shown there

#### Scenario: An app that does not draw the choice

- **WHEN** a job waits in an app where the live check found that the choice is not drawn
- **THEN** `inbox` SHALL tell the agent to ask in words, and the agent SHALL ask the user whether to start, adding at most one line about the panel

### Requirement: The panel button of Claude Code only in chats that use Heyfleet

In the Claude Code desktop app, the small button above the prompt that opens the panel SHALL appear only in a chat that uses Heyfleet: one that holds a Heyfleet name, or in which one of Heyfleet's tools was called. In every other chat it SHALL NOT appear.

#### Scenario: A chat that does not use Heyfleet

- **WHEN** the user opens a new Claude Code chat and works there without Heyfleet
- **THEN** no Heyfleet button SHALL stand above its prompt

#### Scenario: A chat with a name

- **WHEN** a chat holds the name `kq`
- **THEN** the button SHALL stand above its prompt

### Requirement: No card, no window and no web page

Heyfleet SHALL show no card and no window that pops up: not for a job, and not for a friend request. It SHALL serve no web page for the choice or the panel in an app that can draw them by its own means for a plugin.

#### Scenario: A friend request

- **WHEN** an identity adds this app's code
- **THEN** no card and no window SHALL pop up, and the panel SHALL list it as identity-and-friends says

#### Scenario: No web page

- **WHEN** Heyfleet runs in an app that draws the panel by its own means
- **THEN** it SHALL start no web server and open no web page

### Requirement: The buttons are a convenience, not a lock

The choice SHALL help the user decide; no text of Heyfleet SHALL call it a lock or a protection. The README and the skills SHALL say that an agent that may run commands as the user can get around the choice and the setting of a friend, that Heyfleet does not try to stop that, and that what each app itself asks the user, such as before publishing or spending, stays as it is. There SHALL be no guard in the code that keeps an agent from recording a start, changing a setting or ending a job, and no permission that only a terminal can give.

#### Scenario: What the README says

- **WHEN** the README's part on jobs is read
- **THEN** it SHALL say that the buttons are a convenience and not a lock, that an agent with a shell can get around them, and that the app's own questions stay

#### Scenario: A job that starts at once and wants to publish

- **WHEN** a job from a friend that is `at-once` asks the agent to publish a package, and the app asks its user before publishing
- **THEN** Heyfleet SHALL change nothing of that question, and no answer of Heyfleet SHALL tell the agent to skip it

### Requirement: An Orca chat whose agent Orca draws no page for asks in words

In Orca, a chat whose agent Orca names as another than Claude Code (`claude`) or Codex (`codex`), such as Antigravity, SHALL count as an app that does not draw the choice. In it, for a job that waits, `inbox` SHALL tell the agent to ask the user in words, and `show_choice` SHALL show no choice, SHALL say so and SHALL tell the agent to ask in words; neither SHALL point to a choice below the call. Other Orca chats, and one whose agent Orca does not clearly name, SHALL keep the choice.

#### Scenario: An Orca chat that runs Antigravity

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as Antigravity, the agent reads it with `inbox`, and then calls `show_choice` with its id
- **THEN** `inbox` SHALL tell the agent to ask the user in words whether to start, with at most one line that jobs from this friend can be set to start at once in the panel; `show_choice` SHALL show no choice and SHALL tell the agent to ask in words; neither SHALL point to a choice below the call; and the user's yes in words, recorded with `inbox` and `start`, SHALL start the job as in every app

#### Scenario: An Orca chat of another agent that Orca names

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as neither Claude Code nor Codex, such as `gemini`
- **THEN** `inbox` and `show_choice` SHALL answer as in a chat that runs Antigravity

#### Scenario: An Orca chat that runs Claude Code or Codex

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as Claude Code or Codex
- **THEN** `inbox` SHALL tell the agent to call `show_choice`, and `show_choice` SHALL show the choice below the call

#### Scenario: Orca does not clearly name the agent

- **WHEN** a job waits for the user in a chat of an Orca bot, and Orca's list names no agent for that chat, names it twice, or cannot be read
- **THEN** `inbox` SHALL tell the agent to call `show_choice`, and `show_choice` SHALL show the choice below the call
