## ADDED Requirements

### Requirement: The choice in the chat that got a job

When a job waits for the user (message-delivery, "A job starts at once only when its sender is set to start at once"), the chat that got it SHALL show the user the choice of that job in its own record, below the agent's call of `show_choice` with the job's id: who sent it (the app and the computer), the text of the job, and three buttons: "Start", "Do not" and "From now on always start". Under the buttons it SHALL say in one line that "From now on always start" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time. The choice SHALL stay in the chat's record. It SHALL NOT be a window or a card that pops up, and it SHALL NOT stand in the panel. A notice or a question that is no job SHALL get no choice, and a job from a friend that is `at-once` SHALL get none either.

A press SHALL do the same as the user's word:

- "Start" SHALL record the start of the job as allowed by a press of the user, with its time. Then Heyfleet SHALL give that chat one unread report that the user started the job and to read it again with `inbox` and its id, and that report SHALL wake the chat as a notice does.
- "Do not" SHALL end the job as refused, with the fixed result that the user said no, as `send` with `ends` would; the `end` SHALL go to the sender, and the record SHALL say that no start is recorded.
- "From now on always start" SHALL set the sender to `at-once` (identity-and-friends, "Each friend's jobs ask first or start at once") and start the job as "Start" does.

The user MAY answer in words in the chat instead, and that SHALL count the same: the agent records it as message-delivery says, and the choice then shows what was decided.

#### Scenario: A job from a friend that is not trusted yet

- **WHEN** `sam/desk/codex`, which is `ask` here, sends a job to a chat in an app that draws the choice, and the agent calls `show_choice` with its id
- **THEN** the chat's record SHALL show who sent it, the text, the three buttons and the line under them, and no window SHALL pop up

#### Scenario: Start

- **WHEN** the user presses "Start"
- **THEN** the record of the job SHALL say that a press of the user allowed the start and when, and the chat SHALL be woken with the report that the user started it

#### Scenario: Do not

- **WHEN** the user presses "Do not"
- **THEN** the job SHALL end as refused, the sending chat SHALL be woken with that end, and both records SHALL say refused and that no start is recorded

#### Scenario: From now on always start

- **WHEN** the user presses "From now on always start"
- **THEN** the sender SHALL be `at-once` in `friends` `list` and in the panel, the job SHALL be started as by "Start", and the next job from any chat of that app SHALL start at once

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

The mailboxes SHALL be every name and chat name of this app on this computer that a chat holds, the fallback name, and every name and chat name for which an unread message waits. For each, the panel SHALL show the chat that holds it, described by its title where the app gives one, else by its id in the app (identity-and-friends, "A chat's title is read only to show it"), and when that chat took the name; a mailbox that no chat holds now SHALL say so. In Orca they SHALL be the `home` of each Orca bot, held by its Home Chat, and each named chat of an Orca bot. A press on the row of a chat SHALL open that chat in the app, by the app's own means, where the live checks found such a means for that app; where they found none, the row SHALL show enough to find the chat, its title or its id and when it took the name, and a press SHALL do nothing else. The panel SHALL NOT take, give or move a name: the user tells the agent in the chat that is to hold it, and the agent uses `whoami` as today. The panel SHALL show the state that holds each time it is opened or drawn, and after each change. It SHALL show nothing of another app's identity. No step of the panel SHALL need a command that the user types.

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

- **WHEN** the user opens the panel of Codex, where the chat "Release notes" has held `kq/home` since 09:00, no chat holds the fallback `main`, and an unread message waits for `qa/review`
- **THEN** the panel SHALL list `kq/home` with "Release notes" and 09:00, and `main/home` and `qa/review` each as held by no chat

#### Scenario: A press on a mailbox

- **WHEN** the user presses the row of `kq/home` in an app where the live checks found a means to open a chat
- **THEN** the app SHALL open the chat "Release notes"

#### Scenario: An app that cannot open a chat

- **WHEN** the user presses the row of `kq/home` in an app where the live checks found no means to open a chat
- **THEN** nothing else SHALL happen, and the row SHALL still show "Release notes" and 09:00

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

Where an app does not draw the choice, which the live checks of this change find out for Orca and Antigravity, Heyfleet SHALL build nothing else for it: the answers of `inbox` in that app SHALL tell the agent to ask the user in words whether to start, with at most one line that jobs from this friend can be set to start at once in the panel. Where an app draws no panel, the agent SHALL show and change the same things by its tools when the user asks, except the mailboxes, which no tool lists in this version; for such an app the maintainer is asked about them together with the panel. Whether a press on a mailbox row can open its chat, and by which means, SHALL be found out for each app by the live checks; where an app cannot, the row SHALL show enough to find the chat, and the maintainer SHALL be asked at the end of the live checks, as for an app that draws no panel.

#### Scenario: Claude Code

- **WHEN** a job waits in a Claude Code chat of the desktop app, and the user presses the small button above the prompt
- **THEN** the choice SHALL stand in the chat's record, and the panel SHALL open in a pane at the right

#### Scenario: Codex or Copilot

- **WHEN** the user of a Codex or Copilot chat says "open the Heyfleet panel"
- **THEN** the agent SHALL call `open_panel`, and the panel SHALL be drawn in the chat, from where the user can move it to the side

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
