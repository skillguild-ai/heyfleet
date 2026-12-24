## MODIFIED Requirements

### Requirement: The Claude Code home chat keeps listening

A Claude Code chat that holds an identity SHALL be woken by the Stop hook's `asyncRewake` waiter, as the wake table says, with a hook time limit of 24 hours. For the chat that currently holds a name's `home` only, shortly before its waiter runs out with nothing to announce, the plugin SHALL check again that this chat still holds that `home`, and then wake it once with a fixed short line, so the chat ends a tiny turn and its Stop arms a new waiter (cost: one small turn a day for each home chat that stays idle). A chat that no longer holds the `home`, and a named chat, get no such turn. A waiter that died without clearing its record SHALL NOT keep its chat without one: once the time at which it had to end is more than a minute ago, the next Stop SHALL arm a new waiter, also when another program has that process number now. A record with no such time, from an older version, counts as before. When another process keeps the store locked for that whole last look, there is no such turn that day either, and the chat listens again after its next turn. When the app has stopped the chat's session, the Claude Code plugin itself SHALL NOT open, show or bring forward the Claude app or that chat: no supported way to send a stopped desktop chat a new prompt was found (2026-12-19), and every road that restarts one from outside brings the app to the front (tested 2026-12-20). Only the Orca plugin SHALL reopen a stopped home chat, and only as "A stopped Claude Code home chat is reopened when the Mac is idle" says. Until the chat listens again, the hint SHALL follow the next-turn rule of message-delivery: at the first prompt at which a notice the routing still picks for that chat is stored locally, still eligible and not yet announced in that chat.

#### Scenario: Idle for a day

- **WHEN** the chat holding `kb/home` stays idle for 24 hours with its session alive, no notice comes, and the store is not locked for the whole last look
- **THEN** it SHALL run one tiny turn before its waiter runs out, and a notice after that SHALL still wake it

#### Scenario: Session stopped by the app

- **WHEN** the app has stopped the session of the chat holding `kb/home` (for example by updating itself while idle), a notice arrives for `kb`, and the owner keeps using the Mac
- **THEN** nothing SHALL open, show or bring forward the Claude app or that chat, the notice SHALL stay unread, and the chat SHALL get the hint at the first prompt at which the notice is stored locally, still eligible, not yet announced in that chat and still routed to it

#### Scenario: Home moved before the renewal

- **WHEN** chat 1's waiter nears its 24 hours, and chat 2 has taken `kb/home` in the meantime
- **THEN** chat 1 SHALL get no renewal turn

#### Scenario: The process number of a dead waiter is in use again

- **WHEN** a chat's waiter died with its record left behind, its time ended more than a minute ago, another program now has its process number, and the chat ends a turn
- **THEN** a new waiter SHALL be armed, and a notice after that SHALL wake the chat

### Requirement: A stopped Claude Code home chat is reopened when the Mac is idle

The Orca plugin's worker SHALL, every 5 minutes while Orca runs and heyfleet is set up for Orca itself (a pass runs on the Node that this setup recorded), with no two passes at once, look for Claude Code desktop chats on this Mac that hold a name's `home` and whose listener has stopped: no live waiter is recorded and the chat's recorded Claude Code process is not alive, at two looks at least 60 s apart. A recorded waiter whose time ended more than a minute ago SHALL NOT count as live, also when its process number is in use. A chat with no process recorded SHALL count as unknown and be skipped. It SHALL reopen a chat only when, checked again right before the reopen with nothing in between, the Claude app is running (it SHALL never start it), Claude is not the front app, the Mac has had no keyboard or mouse input for at least 10 minutes, Claude's chat records lie under exactly one account folder, the system clock has not moved backwards and has not jumped more than 30 seconds since the attempt was recorded, the chat was not reopened or tried in the last hour, and the app's own record of it is the only match for its current ids, can be read, is not archived, and shows no turn cut short by the app quitting. A chat that fails a check while candidates are picked SHALL be skipped and the pass SHALL go on to the next; if a check fails during the last checks right before the reopen, the pass SHALL remove the attempt and end without trying another chat in that pass. It SHALL reopen at most one chat per pass, with the app's link `claude://code/continue?session=<the app's local id>` and nothing else: no prompt, no typing, no click. About 15 s after the reopen it SHALL put the screen back: hide Claude if it was hidden before, and bring back the app that was in front; if keyboard or mouse input came after the reopen, it SHALL leave the screen as it is. The reopen itself SHALL cost no model turn: the reopened chat's waiter SHALL be armed by a SessionStart hook on `resume` and SHALL wake it only as a waiter armed by Stop does. A named chat, a chat with no identity, and a chat the owner archived or deleted SHALL never be reopened. docs/design.md, "Reopening a stopped Claude Code home chat when the Mac is idle", gives how each check is made.

#### Scenario: Stopped home chat, nobody at the Mac

- **WHEN** the app has stopped the session of the chat holding `kb/home`, its stopped process is recorded, Claude is running and hidden, Chrome is in front, and the Mac has had no keyboard or mouse input for 12 minutes
- **THEN** the worker SHALL open that chat's continue link once; the same chat SHALL start its process with no turn and listen again; and about 15 s later Claude SHALL be hidden and Chrome in front again

#### Scenario: A wake-on notice after the reopen

- **WHEN** a notice for `kb` waits unread, still eligible, routed to the chat holding `kb/home` and not yet announced in it, and that chat has been reopened as above
- **THEN** its SessionStart waiter SHALL claim it and wake the chat with the hint, as a waiter armed by Stop would

#### Scenario: Notice claimed before the stop

- **WHEN** the chat's waiter claimed a notice just before the app stopped the session, and the chat is then reopened
- **THEN** the reopened chat SHALL get no hint for that notice, and the notice SHALL stay unread for its next inbox call

#### Scenario: Owner at the Mac

- **WHEN** the chat holding `kb/home` has stopped, and the Mac had keyboard or mouse input 4 minutes ago
- **THEN** nothing SHALL be opened, shown or brought forward

#### Scenario: Owner comes back just before the reopen

- **WHEN** a pass has chosen the stopped chat holding `kb/home` after 12 idle minutes, and the owner moves the mouse while the pass records its attempt
- **THEN** the pass SHALL NOT open the link, SHALL remove that attempt, and SHALL end the pass

#### Scenario: Owner comes back during the reopen

- **WHEN** the worker has opened the continue link, and the owner moves the mouse 5 s later
- **THEN** the worker SHALL NOT hide Claude or switch apps at 15 s

#### Scenario: Claude in front

- **WHEN** the chat holding `kb/home` has stopped, the Mac is idle, and Claude is the front app, showing another chat
- **THEN** nothing SHALL be opened, and Claude SHALL keep showing that chat

#### Scenario: At most once an hour

- **WHEN** the chat holding `kb/home` was reopened 30 minutes ago and has stopped again
- **THEN** it SHALL NOT be reopened before an hour has passed since that reopen

#### Scenario: Turn running

- **WHEN** the chat holding `kb/home` has no live waiter because a turn is running, and its Claude Code process is alive
- **THEN** it SHALL NOT be reopened

#### Scenario: Process not recorded

- **WHEN** the chat holding `kb/home` has no live waiter and no process recorded for it
- **THEN** it SHALL NOT be reopened

#### Scenario: Archived or deleted chat

- **WHEN** the owner archived the chat holding `kb/home` in the app, or deleted it, and its session has stopped
- **THEN** it SHALL never be reopened, also after the Mac has been idle for hours

#### Scenario: A skipped chat does not hold up another

- **WHEN** the stopped chat holding `kb/home` is archived, and the stopped chat holding `qa/home` passes every check
- **THEN** the pass SHALL skip `kb/home` and reopen `qa/home`, once

#### Scenario: Turn cut short by a quit

- **WHEN** the app's record of the stopped chat holding `kb/home` shows a turn its quit cut short
- **THEN** it SHALL NOT be reopened

#### Scenario: Ids changed

- **WHEN** the app's record that lists the chat's `session_id` holds it only among its earlier ids, or names another local id than the one recorded
- **THEN** it SHALL NOT be reopened

#### Scenario: Claude not running

- **WHEN** the chat holding `kb/home` has stopped, the Mac is idle, and the Claude app is not running
- **THEN** nothing SHALL be opened, and Claude SHALL NOT be started

#### Scenario: Named chat

- **WHEN** the chat holding `kb/review` has stopped, and the Mac is idle
- **THEN** it SHALL NOT be reopened

#### Scenario: Zero or multiple account folders

- **WHEN** Claude's chat records lie under zero account folders or more than one account/organization folder
- **THEN** the pass SHALL NOT reopen any chat

#### Scenario: Clock moved backwards or jumped over 30 seconds

- **WHEN** the system clock moves backwards or jumps more than 30 seconds between recording the attempt and the last check before opening
- **THEN** the pass SHALL NOT open the link, SHALL remove the attempt, and SHALL end the pass

#### Scenario: Failure in last checks ends the pass

- **WHEN** a candidate chat fails any check during the last checks right before opening the link, even if another stopped home chat exists
- **THEN** the pass SHALL remove the attempt and end without trying the next chat in that pass

### Requirement: The same tools everywhere

In Claude Code, Codex, Antigravity and GitHub Copilot the plugin SHALL give four tools. `whoami` SHALL return the own address and friend code, and when given a name (`name` or its older alias `bot`, with an optional `chat` name) SHALL set the chat's identity. `send` SHALL take `to`, `body`, `fyi`, `lifetime` (1 to 604800 seconds), `reply_to`, `retry`, and `from` for a chat with no identity. `fyi` (true or false, default false) SHALL say that the notice is for information and that the sender expects nothing back. A call that still gives `wake`, as older skills do, SHALL get no error, and its value SHALL count for nothing. `inbox` SHALL read the calling chat's unread notices. `friends` SHALL support `list`, `add` with a whole friend code the owner gives, `remove`, and `confirm` for a friend's new keys. Orca bots SHALL get the same actions in the way docs/design.md says. The description of a tool SHALL say what the tool does, and SHALL NOT tell an agent to call it on its own. The results SHALL be the same in every harness, except that in Codex `whoami` with a name and `inbox` SHALL append Codex's hook-trust sentence when the plugin's hooks did not run in that chat.

#### Scenario: Claude Code to Codex

- **WHEN** a Claude Code agent sends "tests pass, see the pull request" to `owner/mac-mini/codex/kb`
- **THEN** the Codex chat holding `kb/home` SHALL read that exact text with `inbox`

#### Scenario: Codex adds hook-trust advice when hooks did not run

- **WHEN** a Codex chat calls `whoami` with a name or `inbox` without a hook ticket
- **THEN** the result SHALL say that the chat has no name and SHALL append Codex's sentence telling the user to switch on and trust the hooks in Settings > Hooks in the Codex app

#### Scenario: Tool server started before setup

- **WHEN** an enabled harness tool server starts before `heyfleet setup` has been run for that harness
- **THEN** it SHALL list all four tools without creating files or starting a mailroom, and every schema-valid tool call SHALL answer `"not set up"` in one sentence that names the setup command of that harness and, for a computer without the `heyfleet` command, how to install it, as what is missing and not as an order, even after setup runs, until the tool server starts again

#### Scenario: A call from an older skill

- **WHEN** a chat calls `send` with `wake` true or false and without `fyi`
- **THEN** the notice SHALL go out as one that expects something, wake its receiver, and show no line that it is for information

### Requirement: Each problem of setup and doctor names a step

Each problem that `setup` or `doctor` reports SHALL say what the user can do about it. For a damaged `identity.json` it SHALL be, in `rotate` too: put it back from a backup, or else delete the app's folder and run setup, with what is lost (the app's friends, chat names and unread notices, and its friend code) and that both sides add each other again. For a `store.db` that SQLite calls damaged, or an own card in it that still has the form of a card but whose content was changed, it SHALL be: quit the agent apps and try again, and only if the problem stays, delete the store and run setup, with the warning that friends, chat names and unread notices of this app are lost. An own card in the store that no longer has the form of a card SHALL count as no card: `doctor` SHALL say to run setup, and setup SHALL publish a new one in its place. When the user has no right to read `identity.json`, or no right to read and write `store.db`, one of its side files that is there, or the app's folder, the step SHALL be to repair that right, and it SHALL name that file. `doctor` SHALL report such a right of the store also when it could read the store itself. For any other error of the store, such as one that is busy or a full disk, the step SHALL be to quit the agent apps and try again, and to look at the free space of the disk. Only for a damaged file SHALL a problem tell the user to delete something. For a subscription that is missing, `doctor` SHALL say that most likely somebody deleted it, because setup makes it without an expiry, and to run setup. For a subscription that cannot be read, the step SHALL fit Google's answer: Pub/Sub switched on and the role for a refusal, a new login for a login that does not count, the project and its topics for one that Google does not find, and the internet connection for the rest. When the robot account may not publish the card, the role SHALL be named as missing for the robot account.

#### Scenario: Damaged identity

- **WHEN** `identity.json` is damaged and the user runs `doctor`, `setup` or `rotate`
- **THEN** the problem SHALL name the backup, the folder to delete, the setup command, and what is lost

#### Scenario: Damaged store

- **WHEN** `store.db` is no database, or the own card in it has the form of a card but a wrong signature, a text that is not valid UTF-8 or a lifetime out of bounds, and the user runs `doctor` or `setup`
- **THEN** the problem SHALL say to quit the agent apps and try again, and then to delete the store and run setup, and following it SHALL give a set-up that `doctor` finds healthy, with the same friend code

#### Scenario: Own card that is no card any more

- **WHEN** the own card in `store.db` no longer has the form of a card
- **THEN** `doctor` SHALL say to run setup and SHALL NOT say to delete anything, and setup SHALL repair it by itself, with the same friend code, friends, chat names and unread notices

#### Scenario: No right to read the file

- **WHEN** `identity.json` or `store.db` is whole, but the user has no right to read it, or `store.db` may only be read, or `store.db-wal` or `store.db-shm` may not be read or written
- **THEN** the problem SHALL say so and name that file, and SHALL NOT say to delete anything

#### Scenario: Store that is busy

- **WHEN** another program keeps `store.db` locked for longer than setup waits
- **THEN** the problem SHALL say to quit the agent apps and try again, and SHALL NOT say to delete anything

#### Scenario: Google refuses the subscription

- **WHEN** Google answers `doctor` or `setup` with 403 when it asks for a subscription
- **THEN** the problem SHALL name the command that switches Pub/Sub on in that project and the role Pub/Sub Editor

#### Scenario: Missing subscription

- **WHEN** a subscription of an app that is set up is gone, and the user runs `doctor`
- **THEN** the problem SHALL say that it is missing and was most likely deleted, SHALL NOT say that it expired, and SHALL name the setup command of that app

### Requirement: An answer fits the chat that asked

`whoami`, `send` and `inbox` SHALL NOT send a chat to a step that cannot work for it. In every app, their answers to a chat with no name SHALL say what is missing, and SHALL NOT offer a step to take a name, because an agent would take a name that its user has not asked for: `send` without `reply_to` says that a send then needs `reply_to`, `inbox` that the chat has no inbox, and `whoami` that it receives nothing. A worker of an Orca bot is temporary: its answers SHALL say so and name `from` and `reply_to`, and SHALL NOT tell it to set a name or say that the calling chat is not known. In Orca, the description of `whoami` SHALL say that the name is the chat's own Orca bot, that a chat other than the Home Chat needs a chat name other than `home`, and that a worker sets none; it SHALL NOT offer `home` as the default. In Codex, the advice for a call without a hook ticket SHALL name both causes: a chat that was started in a terminal, where only a new chat in the Codex app helps, and hooks that are switched off or not trusted, which the user switches on and trusts.

#### Scenario: Worker of an Orca bot asks

- **WHEN** a worker of an Orca bot calls `whoami` with or without a name, `send` without `reply_to`, or `inbox`
- **THEN** each answer SHALL say that a worker is temporary, and none SHALL name `whoami` as a step or say that the harness did not say which chat calls

#### Scenario: Codex chat started in a terminal and resumed in the app

- **WHEN** such a chat calls `whoami` with a name, or `inbox`
- **THEN** the answer SHALL say that a chat started in a terminal can take no name, and to start a new chat in the Codex app

#### Scenario: A chat that nobody named asks

- **WHEN** a chat with no name, in any app, calls `whoami` without a name, `send` without `reply_to`, or `inbox`
- **THEN** each answer SHALL say that the chat has no name and what follows from that, and none SHALL say to set a name or name `whoami` as a step

### Requirement: The Orca status bar item says what is going on

The Orca plugin's item in Orca's status bar SHALL show one of these, the first that is true:

1. Not set up: Orca has no finished setup of Heyfleet. Icon `wrench`, text `Set up Heyfleet`, tone accent; the tooltip SHALL name the two commands `npm install -g @skillguild/heyfleet` and `heyfleet setup --harness orca`.
2. Heyfleet does not run or cannot work: the mailroom ended soon after its start, more than once in a row, or for about a minute it has met problems and got no answer from Google when it asked for notices. Icon `warning`, text `Heyfleet problem`, tone warning; the tooltip SHALL say that no notices come in and name `heyfleet doctor --harness orca`.
3. The Google login counts as failed (see "A Google login that ran out is shown"). Icon `warning`, text `Google login`, tone warning; the tooltip SHALL name `gcloud auth login`.
4. A notice for an Orca bot came in less than one minute ago. Icon `flag`, text `From` and the usual name of the sender's app (Claude Code, Codex, Antigravity, GitHub Copilot or Orca), tone accent. With several, the newest SHALL count, and its minute.
5. All is well. Icon `flag`, text `Heyfleet`, tone neutral; the tooltip SHALL say that Heyfleet is on and how many notices came in since midnight, local time.

The tooltip SHALL be one sentence. With a notice from just before midnight, the tooltip SHALL say so, and not that it has just come in and that none came in today. The item SHALL follow a change by itself within a few seconds; the end of the setup, and the start and the end of a problem while the mailroom runs, may take about two minutes. A mailroom that ends and runs again at its next start SHALL NOT show as a problem, nor SHALL one that waits because another process does the work. The time that the computer slept SHALL NOT count. The item does not show a problem with a single notice, with sending or with waking a chat; Orca's log does. It SHALL show no text of a notice and nothing else that a sender chose: when the app of a sender is none of the five or not known, the text SHALL be `From another app`. An update of the item that Orca refuses SHALL change nothing for the mailroom. The plugin SHALL ask Orca for no new access for the item.

#### Scenario: Just installed

- **WHEN** the plugin is switched on in an Orca that Heyfleet was never set up for
- **THEN** the item SHALL show `Set up Heyfleet`, and its tooltip the two commands

#### Scenario: Setup is done

- **WHEN** the user runs `heyfleet setup --harness orca` while the item shows `Set up Heyfleet`
- **THEN** the item SHALL show `Heyfleet` about a minute later at most, with no restart of the plugin

#### Scenario: A notice from Codex

- **WHEN** a notice from Codex for an Orca bot has just come in
- **THEN** the item SHALL show `From Codex` for one minute, and then `Heyfleet` again, with one more notice in the tooltip

#### Scenario: Two notices within a minute

- **WHEN** a notice from Claude Code comes in 40 seconds after one from Codex
- **THEN** the item SHALL show `From Claude Code` until one minute after the second one came in

#### Scenario: The login runs out right after a notice

- **WHEN** the Google login counts as failed while the item shows `From Codex`
- **THEN** the item SHALL show `Google login` until the login works again

#### Scenario: Orca cannot change the item

- **WHEN** each update of the item fails, as on a server without a window
- **THEN** notices SHALL reach their bots as before

#### Scenario: Damaged settings

- **WHEN** `config.json` of Orca is damaged and Orca starts
- **THEN** the item SHALL show `Heyfleet problem` within a few seconds, with `heyfleet doctor --harness orca` in its tooltip, and `Heyfleet` again by itself soon after the file is repaired

#### Scenario: Settings changed under a running mailroom

- **WHEN** setup changes the address while the mailroom of Orca runs, or Google refuses every pull
- **THEN** the item SHALL show `Heyfleet problem` after about a minute, for as long as that lasts

#### Scenario: One restart

- **WHEN** the mailroom ends once and works again when the plugin has started it again
- **THEN** the item SHALL NOT show `Heyfleet problem`

#### Scenario: A notice just before midnight

- **WHEN** a notice came in at 23:59:40 and it is now 00:00:10
- **THEN** the tooltip SHALL say that the notice came in just before midnight and that none came in today
