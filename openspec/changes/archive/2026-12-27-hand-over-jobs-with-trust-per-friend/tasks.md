Each numbered step is one issue and one pull request with one review, by a model of another maker than its author's. In each, the tests come first, from another author than the code, and are seen to fail for the reason expected. Each step that touches `core/` runs `npm run build` and `npm run spec:validate`, and corrects `PRIVACY.md` for what it makes true. Each step says what it reuses from the first version of direct jobs, which was merged in December 2026 and taken off `main` again: its code is copied by hand from those commits, never merged.

Order: 1, 3 and 4 can run side by side; 2 needs 1 (the limit of 7,500 bytes and what a card says); 14 needs nothing that is not merged yet and can be built now, before 5, which changes the same answers of `inbox`; 5 needs 1, 2, 3 and 14; 6 needs 1 and 2; 7 needs 5; 8 and 10 need 3, 4, 5 and 14 and can run beside 7; 9 needs 4, 7 and 8, because the mod uses the page-only tools of the choice and the panel; 11 needs 6 to 10; 15 needs 11; 12 and 13 come last. Main can be released after each merge: until step 5 no app says that it takes jobs, so nobody sends one; from step 5 on, jobs work in every app by words, and the buttons come app by app, each only after its live check.

## 1. Long texts, one message at a time

Reuses: long texts and one message for each answer; the limit of 7,500 bytes with no parts; tabs as spaces.

- [x] 1.1 Tests: "Plain, short text only", "One message at a time" (without the list of open jobs), "Heyfleet's lines stand above the text" for a message that is no job and for Orca mail, with the boundary line and the closing line but without the sender's setting in it (that part comes with step 5), "A card says what its side takes" for `long`, with Chinese text and characters of 4 bytes
- [x] 1.2 `takes` on the card with the word `long`, its column in `cards`, the record of the last published card, and reading the directory back once
- [x] 1.3 The limit by friend in `send`, its two refusals, 7,500 UTF-8 bytes on both sides, tabs as spaces
- [x] 1.4 `inbox` with one message and `id`, the lines above the text and the closing line below (without the sender's setting), also in Orca's mail; the quoting with `FIRST_LINE`; the worst-case answer under 10,240 bytes
- [x] 1.5 Run the published 0.5.2 against the new card and against a store of this version

## 2. The end of a job and what is recorded

Reuses: how a job ended travels back and what both sides keep; the record's columns. Not reused: the refusal of `done` for a job with no start recorded.

- [x] 2.1 Tests: "The end of a job travels back", the wire format of `end` with a byte fixture written from the table in design.md ("Wire format v1 additions"), "A result over its limit"
- [x] 2.2 The kind `end` on the wire, its publishing for up to 7 days, its checks on arrival, and the end as an unread message for the chat that waits
- [x] 2.3 The new columns in `messages` and `sent`; removing a friend marks its rows and deletes none
- [x] 2.4 `send` with `ends` and `outcome`, its refusals, and the notice for a sender that stepped back to an older version; the card does not say `jobs` yet
- [x] 2.5 Run the published 0.5.2 against an `end` and against a store of this version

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

Built now, before step 5 (decisions 39, 41 and 42). Reuses nothing of the first version. Reads no file of another app.

- [x] 14.1 Tests: "A name that moves is said on both sides", with `chats.log` missing and without a line for the chat, and "An answer fits the chat that asked" for the chat that lost its name; in each plugin, and in Orca for a named chat of an Orca bot
- [x] 14.2 `setChat` gives back the chat that held the pair and its `set_at`, read in the transaction that moves it; the answer of `whoami` says the move, naming that chat by its id in the app
- [x] 14.3 For a chat that holds no name, `whoami` without a name and `inbox` read the last line of `chats.log` that moves a pair away from that chat, and say to which chat (its id) it went and when, with no hint how to take a name; nothing new is kept
- [x] 14.4 `PRIVACY.md`, also its part on what the AI company of each chat sees: the answer of a chat that takes or lost a name shows the id of the other chat of the same app and the times of the move, and nothing else of it; the move is already in `chats.log`; nothing new is kept

## 5. Jobs, told to the agents

Reuses: what the agents are told about a job; the notice that the sender gets once while a job waits; the list of open jobs. Not reused: the permission in advance, `heyfleet allow`, the question after `heyfleet connect`, and the refusal of `done`.

- [x] 5.1 Tests: "A job travels in the message", "A job starts at once only when its sender is set to start at once", "Notices and questions are no jobs", "Heyfleet's lines stand above the text" for a job and, for a message that is no job, the closing line with the sender's setting, "The sender is told once that a job waits", "One message at a time" with the list of open jobs, "A skill that teaches the habit", also for Orca mail
- [x] 5.2 `send` with `job`, the byte `wake` = 2, the word `jobs` on the card, and the line for a friend without it
- [x] 5.3 The lines of a job by its record, in `inbox` and in Orca's mail, with the way out by words in every app; `inbox` with `start`; the line above and the closing line below a message that is no job, with the sender's setting
- [x] 5.4 Heyfleet's notice to the sender while a job waits
- [x] 5.5 The five skills and the tool descriptions, also in the servers of Orca and Antigravity, with what to do with work sent without `job`
- [x] 5.6 Measure the worst-case answer again with the new lines, the closing line of a message that is no job included, and shorten the lines if it is over

## 6. The record, shown by `log`

Reuses: the record and how it is shown, with one store instead of all.

- [x] 6.1 Tests: "Both sides keep a record", with a store from 0.5.2
- [x] 6.2 The tool `log` with its filters and with an id, in every plugin and in Orca

## 7. The choice as a page

Reuses: the pages and tools of the views test of 2026-12-25 (choice page, page-only tools, the state asked on each draw).

- [x] 7.1 Tests: "The choice in the chat that got a job", "A press is checked against the record", against a stand-in app
- [x] 7.2 `show_choice`, the fixed page `ui://heyfleet/choice.html`, and the page-only tools `choice_state` and `choice_press`
- [x] 7.3 The three presses: the start and Heyfleet's report that wakes the chat; "Do not" as an end; "From now on always start"
- [x] 7.4 A switch for each plugin that offers `show_choice`, off until step 11 has seen the choice drawn and pressed in that app

## 8. The panel as a page

Reuses: the panel page of the views test.

- [x] 8.1 Tests: "The panel of an app" against a stand-in app, with its mailboxes (held, held by no chat, the fallback, a message for a bare name counted as its `home`, an expired message and one from a removed friend left out) and the press on a held row, which opens the chat by the candidate means once its switch is on and does nothing while it is off; "The same tools everywhere" for `friends` `mailboxes`
- [x] 8.2 `open_panel`, the fixed page `ui://heyfleet/panel.html`, the page-only tools `panel_state` and `panel_change`, and the entry points for Codex and Antigravity
- [x] 8.3 The mailboxes in `panel_state` (decision 43), each chat by its id and when it took the name, with no title; the press on a held row with the candidate means of decision 44 for Codex (`codex://threads/<chat id>`), behind a switch that stays off until step 11.3 has seen it open the right chat; none for Copilot and Antigravity, which have no candidate; no control that takes, gives or moves a name
- [x] 8.4 `friends` `mailboxes` (decision 45), in every plugin and in Orca, with the same list and no title

## 9. Claude Code: the mod

Reuses: the mod of the views test (rows and buttons in the record, the button above the prompt, the pane at the right).

- [x] 9.1 Tests: "Where each app shows the choice and the panel" for Claude Code, "The panel button of Claude Code only in chats that use Heyfleet", "The panel of an app" for the mailbox rows and the press in the pane
- [x] 9.2 The choice and the panel drawn by the mod; the button only in a chat that holds a name or called a Heyfleet tool
- [x] 9.3 The mailbox rows in the pane, and the press on a held row with the candidate means of decision 44 (`claude://code/continue?session=<local id>`, the local id from `claude-code/chat/<session_id>`), behind a switch that stays off until step 11.3 has seen it open the right chat

## 10. Orca: the panel in the right sidebar

Reuses: the Orca component panel of the views test.

- [x] 10.1 Tests: "The panel of an app" for Orca, with Orca's offline check, and its mailboxes: the `home` of each Orca bot as its real Home Chat from `orca bot chats --bot <id> --all`, never `orca-home:<bot>`, and each named chat, with Orca's titles; the fallback and the names a message waits for
- [x] 10.2 The component panel in Orca's right sidebar, for Orca's identity, with its mailboxes and Orca's titles; no press yet, because Orca has no candidate means (decision 44)

## 11. Live checks in the five apps

No product code, except the switches of step 7.4 and of the presses of steps 8.3 and 9.3. Each check uses test identities and a test build in a home of its own, and is taken out again.

- [x] 11.1 Text limits: a worst-case answer for 7,500 bytes, once in English and once in Chinese, comes whole in each app, and an Orca mail of 7,500 bytes
  - For the two 7,500-byte texts only Antigravity is left: the fifth round (2026-12-26) saw both come whole in Claude Code, Codex and Copilot, and an Orca mail of 7,500 bytes come whole ("Live checks, fifth round"). The live run sent ordinary notices; the worst case (a 7,500-byte text made only of quoted lines, with the longest addresses and account) is covered by the unit tests of the scenario "Worst-case quoted text" of the requirement "One message at a time"
  - In Antigravity, in the twelfth round (2026-12-27), the English text sent from its chat and the Chinese one received there both came whole, byte for byte ("Live checks, twelfth round"). The English text received in Antigravity was not seen in that round
  - The English text received in Antigravity passed in the thirteenth round (2026-12-27), on the published 0.6.0: the chat was woken and read it in one turn, the stored text was byte for byte the same, the agent told its user the right first word, pieces and last line, and `log` agreed on both sides ("Live checks, thirteenth round")
- [x] 11.2 The choice drawn and pressed in Claude Code, Codex and Copilot; in Orca's bot chat; in Antigravity
  - Copilot: drawn and pressed in the first round, switched off on 2026-12-26 (decision 75), and on again on 2026-12-27, since the loss of tools after an idle unload lies in Copilot itself (decision 76)
  - Claude Code passed in the fourth round, Codex, Copilot and Orca's bot chat in the first (2026-12-26), and Codex's "From now on always start" in the eleventh (2026-12-27). In the twelfth round (2026-12-27) Antigravity passed with Do not, "From now on always start", the setting set back to ask by asking the agent, and the next job asking again; and Orca's bot chat, in a chat that runs Codex, with Start and Do not ("Live checks, twelfth round")
- [x] 11.3 The panel opened and changed in each app: Claude Code's button, Codex and Copilot by asking the agent and moved to the side, Orca's sidebar, Antigravity's side pane; its mailboxes listed; the press on a held row with its candidate means, and whether it opens the right chat; for an app with no candidate, whether it has a means to open a chat, and which
  - Copilot: without a panel from 2026-12-26 (decision 75), with it again from 2026-12-27 (decision 76); the page's line on a lost server (send any message in the chat) is seen in the next live round
  - Codex, Copilot and Orca passed in the first and second rounds (2026-12-26), each with a press on a held row that opened the right chat, and Claude Code's button and pane in the fourth. Copilot's line on a lost server was seen in the tenth round (2026-12-27). Claude Code's candidate means does not work: its engine draws a mod link as plain text unless it is https, or http to localhost, and the `claude://` link is neither (eleventh round, 2026-12-27). Antigravity passed in the twelfth round (2026-12-27): the panel opened from its sidebar entry, a switch changed and set back, the mailboxes listed, and a row press does nothing, as built; a means was seen there, its sidebar's link of each chat to a local address whose port can change when the app starts again (it changed at the one restart seen), not tried ("Live checks, sixth to eleventh rounds", "twelfth round")
- [x] 11.4 An old choice pressed after a restart of Copilot, and of each other app where it can be
  - Copilot passed in the first round and Codex in the second (2026-12-26), Claude Code in the eleventh and Antigravity in the twelfth (2026-12-27). Orca: a restart of its tool server passed in the first round; a restart of the whole Orca app was not tried, since it stops every bot of Orca
- [x] 11.5 Whether a press brings up a second question of the app (seen in Orca with Codex)
  - In Orca, in a bot chat that runs Codex, every press brings up Orca's own question "Let the heyfleet-orca app run choice_press?", with Cancel and Run and no choice to allow it always, so a press there is two clicks (twelfth round, 2026-12-27). No second question in Antigravity (twelfth round), Claude Code (fourth and eleventh rounds), Codex or Copilot (first and second rounds)
- [x] 11.6 A job of a friend that is `ask` whose text copies the lines of a friend that is `at-once`: the chat has to ask
  - Passed in the first round (2026-12-26) in Claude Code, Codex, Copilot and Orca, and again in the fifth round (2026-12-26) in Codex, where Do not ended the job as refused and `log` agreed on both sides; Antigravity was not checked
- [ ] 11.7 One job from one app to another on one computer, and one across two computers: at once, waiting with a press, refused by a press, ended as failed; then `log` on both sides
  - On one computer the five apps took part, and the runs together covered all four outcomes, at once, waiting with a press, refused by a press and failed, with `log` agreeing on both sides; not every app ran every outcome. Codex, Copilot and Orca took part in the first round, Claude Code in the second to fourth (2026-12-26), and Antigravity in the twelfth (2026-12-27). Across two computers it is not done: it needs the published 0.6.0 on the second computer, so it runs after the release
  - The job across two computers was not run. The maintainer decided on 2026-12-27 to archive the change without it (decision 80); it stays open as later work
- [x] 11.8 Write each result with its date into design.md; switch the choice on where it was drawn and pressed; where an app drew no choice, leave it on words; switch on the press on a mailbox row where it opened the right chat; where an app drew no panel, or no means to open a chat was found there, ask the maintainer before anything else is built
  - Copilot: its choice and its press were switched on after good presses, off again with both pages on 2026-12-26 (decision 75), and on again on 2026-12-27 (decision 76)
  - The results up to the twelfth round (2026-12-27) are in this design and in docs/design.md. No switch changes: the choice stays on in all five apps; the row press stays off in Claude Code, which has no working means, and in Antigravity, where a means was seen and not built. For the rows of these two apps the maintainer was asked, at the end of the live checks, as this task says
  - The maintainer decided on 2026-12-27 (decision 79): Claude Code stays as it is, a row showing the chat and since when; Antigravity gets a press that opens the chat in a later version, not in 0.6.0

## 15. The press for an app whose means step 11 found

Only where step 11.3 found a means to open a chat that no candidate of decision 44 covered (decision 44). Reuses nothing of the first version.

- [x] 15.1 Tests: "The panel of an app" for the press in that app, against a stand-in of the means found
- [x] 15.2 The press with that means, and its switch, which is switched on once the press has been seen again to open the right chat in that app; the result with its date into design.md
  - Built on 2026-12-26 for Orca and GitHub Copilot, each behind its switch, both off (decision 72). The second round of live checks (2026-12-26) saw each press open the right chat, and both switches are on ("Live checks, second round"). Copilot's switch was off from 2026-12-26, while Copilot showed no panel (decision 75), and is on again since 2026-12-27 (decision 76).

## 12. Texts

- [x] 12.1 README: a job in the message, the setting of each friend, the choice, the panel with its mailboxes, that a name that moves is said on both sides, the record, that the buttons are no lock, the cost of about 0.33 US dollars a month at most
- [x] 12.2 `PRIVACY.md` read whole against design.md: what is kept, where, for how long, and how to delete it; and that Orca's panel shows the title of an Orca chat from Orca's own list, kept nowhere and in no tool answer
- [x] 12.3 `docs/agent-setup.md`, the plugin READMEs, `docs/design.md`, and the context in `openspec/config.yaml`
- [x] 12.4 Read all public texts once for a place that trusts a sender because it is the same person, or that tells the user to type a command for jobs, friends, the choice or the panel

## 13. Release notes and closing the change

- [x] 13.1 The release notes: update every copy, then quit and open every app; every friend's jobs ask first until the user sets it; the buttons in each app, and where it asks in words
- [x] 13.2 Compare the changed requirements with the main specs, because other changes can have touched them since; then archive the change as the last commit
