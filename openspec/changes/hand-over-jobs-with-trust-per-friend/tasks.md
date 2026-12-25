Each numbered step is one issue and one pull request with one review, by a model of another maker than its author's. In each, the tests come first, from another author than the code, and are seen to fail for the reason expected. Each step that touches `core/` runs `npm run build` and `npm run spec:validate`, and corrects `PRIVACY.md` for what it makes true. Each step says what it reuses from the first version of direct jobs, which was merged in December 2026 and taken off `main` again: its code is copied by hand from those commits, never merged.

Order: 1, 3 and 4 can run side by side; 2 needs 1 (the limit of 7,500 bytes and what a card says); 14 needs nothing that is not merged yet and can be built now, before 5, which changes the same answers of `inbox`; 5 needs 1, 2, 3 and 14; 6 needs 1 and 2; 7 needs 5; 8 and 10 need 3, 4, 5 and 14 (the titles of the chats) and can run beside 7; 9 needs 4, 7 and 8, because the mod uses the page-only tools of the choice and the panel; 11 needs 6 to 10; 12 and 13 come last. Main can be released after each merge: until step 5 no app says that it takes jobs, so nobody sends one; from step 5 on, jobs work in every app by words, and the buttons come app by app, each only after its live check.

## 1. Long texts, one message at a time

Reuses: long texts and one message for each answer; the limit of 7,500 bytes with no parts; tabs as spaces.

- [x] 1.1 Tests: "Plain, short text only", "One message at a time" (without the list of open jobs), "Heyfleet's lines stand above the text" for a message that is no job and for Orca mail, with the boundary line and the closing line but without the sender's setting in it (that part comes with step 5), "A card says what its side takes" for `long`, with Chinese text and characters of 4 bytes
- [x] 1.2 `takes` on the card with the word `long`, its column in `cards`, the record of the last published card, and reading the directory back once
- [x] 1.3 The limit by friend in `send`, its two refusals, 7,500 UTF-8 bytes on both sides, tabs as spaces
- [x] 1.4 `inbox` with one message and `id`, the lines above the text and the closing line below (without the sender's setting), also in Orca's mail; the quoting with `FIRST_LINE`; the worst-case answer under 10,240 bytes
- [x] 1.5 Run the published 0.5.2 against the new card and against a store of this version

## 2. The end of a job and what is recorded

Reuses: how a job ended travels back and what both sides keep; the record's columns. Not reused: the refusal of `done` for a job with no start recorded.

- [ ] 2.1 Tests: "The end of a job travels back", the wire format of `end` with a byte fixture written from the table in design.md ("Wire format v1 additions"), "A result over its limit"
- [ ] 2.2 The kind `end` on the wire, its publishing for up to 7 days, its checks on arrival, and the end as an unread message for the chat that waits
- [ ] 2.3 The new columns in `messages` and `sent`; removing a friend marks its rows and deletes none
- [ ] 2.4 `send` with `ends` and `outcome`, its refusals, and the notice for a sender that stepped back to an older version; the card does not say `jobs` yet
- [ ] 2.5 Run the published 0.5.2 against an `end` and against a store of this version

## 3. The setting of each friend

Reuses: the `friends` actions `jobs` and `connect` of the unfinished branch of 2026-12-25, with the setting made per friend; its check against a removal by an older version.

- [x] 3.1 Tests: "Each friend's jobs ask first or start at once", "The agent connects the apps on one computer", "Connect every identity on one machine" (setup's line), "New keys keep the same inbox" (the recovery), "Friend states shown to the owner"
- [x] 3.2 The columns `jobs` and `jobs_since` in `friends`, their end at a removal, and the row in `audit` for each change
- [x] 3.3 `friends` with `jobs`, its line for `at-once`, and `ask` or `at-once` in `friends` `list`
- [x] 3.4 `friends` with `connect`, doing what `heyfleet connect` does; setup's line without a terminal or without an answer, and the recovery after a key change, name the agent and no command
- [x] 3.5 Run the published 0.5.2 against a store of this version, with a friend removed there and added again

## 4. Those who added this side

Reuses: the hellos kept since 0.4 and their deletion when they run out.

- [x] 4.1 Tests: "Those who added you are listed", "Friend code", the scenario "A kept hello is listed and reaches no chat"
- [x] 4.2 The entries under "added you, not added by you yet" in `friends` `list`, and an add with the code of such an entry

## 14. A name that moves is said on both sides

Built now, before step 5 (decisions 39, 41 and 42). Reuses nothing of the first version.

- [ ] 14.1 Tests: "A name that moves is said on both sides", "A chat's title is read only to show it" with a stand-in file for each app's place of decision 42 and one that cannot be read, "An answer fits the chat that asked" (scenario "A chat whose name moved asks"); in each plugin, and in Orca for a named chat of an Orca bot
- [ ] 14.2 `setChat` gives back the chat that held the pair and its `set_at`, read in the transaction that moves it; the answer of `whoami` says the move
- [ ] 14.3 For a chat that holds no name, `whoami` without a name and `inbox` read the last line of `chats.log` that moves a pair away from that chat, and say where it went, when, and that the chat can take it back on its user's word; nothing new is kept
- [ ] 14.4 The title of a chat, read at the moment of the answer from the place that decision 42 names for each app, only the title, a database opened read-only, nothing kept; in Orca from Orca's list of the bot's chats; the id where no title can be had
- [ ] 14.5 `PRIVACY.md`: a plugin reads the title of a chat that it names, from the app's own files or in Orca from Orca's list, only to show it, and keeps nothing; the move is already in `chats.log`

## 5. Jobs, told to the agents

Reuses: what the agents are told about a job; the notice that the sender gets once while a job waits; the list of open jobs. Not reused: the permission in advance, `heyfleet allow`, the question after `heyfleet connect`, and the refusal of `done`.

- [ ] 5.1 Tests: "A job travels in the message", "A job starts at once only when its sender is set to start at once", "Notices and questions are no jobs", "Heyfleet's lines stand above the text" for a job and, for a message that is no job, the closing line with the sender's setting, "The sender is told once that a job waits", "One message at a time" with the list of open jobs, "A skill that teaches the habit", also for Orca mail
- [ ] 5.2 `send` with `job`, the byte `wake` = 2, the word `jobs` on the card, and the line for a friend without it
- [ ] 5.3 The lines of a job by its record, in `inbox` and in Orca's mail, with the way out by words in every app; `inbox` with `start`; the line above and the closing line below a message that is no job, with the sender's setting
- [ ] 5.4 Heyfleet's notice to the sender while a job waits
- [ ] 5.5 The five skills and the tool descriptions, also in the servers of Orca and Antigravity, with what to do with work sent without `job`
- [ ] 5.6 Measure the worst-case answer again with the new lines, the closing line of a message that is no job included, and shorten the lines if it is over

## 6. The record, shown by `log`

Reuses: the record and how it is shown, with one store instead of all.

- [ ] 6.1 Tests: "Both sides keep a record", with a store from 0.5.2
- [ ] 6.2 The tool `log` with its filters and with an id, in every plugin and in Orca

## 7. The choice as a page

Reuses: the pages and tools of the views test of 2026-12-25 (choice page, page-only tools, the state asked on each draw).

- [ ] 7.1 Tests: "The choice in the chat that got a job", "A press is checked against the record", against a stand-in app
- [ ] 7.2 `show_choice`, the fixed page `ui://heyfleet/choice.html`, and the page-only tools `choice_state` and `choice_press`
- [ ] 7.3 The three presses: the start and Heyfleet's report that wakes the chat; "Do not" as an end; "From now on always start"
- [ ] 7.4 A switch for each plugin that offers `show_choice`, off until step 11 has seen the choice drawn and pressed in that app

## 8. The panel as a page

Reuses: the panel page of the views test.

- [ ] 8.1 Tests: "The panel of an app" against a stand-in app, with its mailboxes (held, held by no chat, the fallback, a name an unread message waits for) and a press on a row that does nothing until step 11 switches it on
- [ ] 8.2 `open_panel`, the fixed page `ui://heyfleet/panel.html`, the page-only tools `panel_state` and `panel_change`, and the entry points for Codex and Antigravity
- [ ] 8.3 The mailboxes in `panel_state` (decision 43), each chat described by its title as in step 14, read when the panel is drawn; a press on a row that opens the chat by the app's means, off for each app until step 11.3 has found that means; no control that takes, gives or moves a name

## 9. Claude Code: the mod

Reuses: the mod of the views test (rows and buttons in the record, the button above the prompt, the pane at the right).

- [ ] 9.1 Tests: "Where each app shows the choice and the panel" for Claude Code, "The panel button of Claude Code only in chats that use Heyfleet"
- [ ] 9.2 The choice and the panel drawn by the mod, the panel with its mailboxes; the button only in a chat that holds a name or called a Heyfleet tool

## 10. Orca: the panel in the right sidebar

Reuses: the Orca component panel of the views test.

- [ ] 10.1 Tests: "The panel of an app" for Orca, with Orca's offline check, and its mailboxes: the `home` of each Orca bot with its Home Chat, and each named chat, by their titles in Orca
- [ ] 10.2 The component panel in Orca's right sidebar, for Orca's identity, with its mailboxes; a press on a row that opens the chat in Orca, off until step 11.3 has found Orca's means

## 11. Live checks in the five apps

No product code, except the switches of step 7.4. Each check uses test identities and a test build in a home of its own, and is taken out again.

- [ ] 11.1 Text limits: a worst-case answer for 7,500 bytes, once in English and once in Chinese, comes whole in each app, and an Orca mail of 7,500 bytes
- [ ] 11.2 The choice drawn and pressed in Claude Code, Codex and Copilot; in Orca's bot chat; in Antigravity
- [ ] 11.3 The panel opened and changed in each app: Claude Code's button, Codex and Copilot by asking the agent and moved to the side, Orca's sidebar, Antigravity's side pane; its mailboxes listed, with the title of each chat found by the id that the hooks give (decision 42) and whether reading it asks the user anything; whether a press on a row can open that chat by the app's own means, and by which
- [ ] 11.4 An old choice pressed after a restart of Copilot, and of each other app where it can be
- [ ] 11.5 Whether a press brings up a second question of the app (seen in Orca with Codex)
- [ ] 11.6 A job of a friend that is `ask` whose text copies the lines of a friend that is `at-once`: the chat has to ask
- [ ] 11.7 One job from one app to another on one computer, and one across two computers: at once, waiting with a press, refused by a press, ended as failed; then `log` on both sides
- [ ] 11.8 Write each result with its date into design.md; switch the choice on where it was drawn and pressed; where an app drew no choice, leave it on words; switch on the press on a mailbox row where it opened the chat; where an app drew no panel, or a press cannot open a chat there, ask the maintainer before anything else is built

## 12. Texts

- [ ] 12.1 README: a job in the message, the setting of each friend, the choice, the panel with its mailboxes, that a name that moves is said on both sides, the record, that the buttons are no lock, the cost of about 0.33 US dollars a month at most
- [ ] 12.2 `PRIVACY.md` read whole against design.md: what is kept, where, for how long, and how to delete it; and what is read that is not Heyfleet's own: the title of a chat, from the app's own files or in Orca from Orca's list, only when an answer or the panel names that chat, and kept nowhere
- [ ] 12.3 `docs/agent-setup.md`, the plugin READMEs, `docs/design.md`, and the context in `openspec/config.yaml`
- [ ] 12.4 Read all public texts once for a place that trusts a sender because it is the same person, or that tells the user to type a command for jobs, friends, the choice or the panel

## 13. Release notes and closing the change

- [ ] 13.1 The release notes: update every copy, then quit and open every app; every friend's jobs ask first until the user sets it; the buttons in each app, and where it asks in words
- [ ] 13.2 Compare the changed requirements with the main specs, because other changes can have touched them since; then archive the change as the last commit
