## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. When that chat holds a name, and a notice that the routing picks for it is unread, still eligible as for any announcement, stored locally, and not yet told to that chat's AI, the hook SHALL add the fixed hint to the running turn as `additionalContext`, and SHALL record, in the same transaction, that it told those notices in that chat. A notice SHALL count as told to a chat once a hint, a line of ours that started a turn there, or this hook told it; a line of ours that still waits in the queue has told nothing. The hint SHALL be the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL tell each notice at most once in a chat. It SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the standalone Codex command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the queued line. The mailroom SHALL go on queueing its line as "Codex plugin in the Codex app" says, for an idle chat and for the end of the turn: when that line starts and the chat has read every notice, the prompt hook SHALL stop it before the model runs; when a notice is still unread, the line SHALL start a turn. The hook runs only once the user has trusted the plugin's hooks again in the Codex app after the update that brings it; until then the queued line works as before. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice arrives for `kq` while the Codex chat holding `kq/home` is in a turn, its line waits in the queue, and the turn then makes a tool call
- **THEN** the hook SHALL add the fixed hint for `kq` to the running turn after that call, with no notice text, and the turn SHALL go on (not yet seen)

#### Scenario: The next tool call

- **WHEN** the hook told a notice in a running turn, and the turn makes another tool call before the chat reads it
- **THEN** the hook SHALL add nothing for that notice

#### Scenario: A new notice in a turn that our line started

- **WHEN** a line of ours started the running turn, and a new notice arrives for that chat during it
- **THEN** after the next tool call the hook SHALL tell the new notice, and SHALL tell nothing for the notices that the line had already counted

#### Scenario: The line after a turn in which everything was read

- **WHEN** the hook told the notices in a running turn, the chat read them all, and the queued line starts after the turn
- **THEN** the prompt hook SHALL stop the line before the model runs

#### Scenario: The hooks are not trusted again

- **WHEN** the plugin was updated, and the user has not trusted its hooks again in the Codex app
- **THEN** no hook SHALL run, and the queued line SHALL start after the turn, as before

#### Scenario: A chat with no name

- **WHEN** a tool call ends in a Codex chat that holds no name
- **THEN** the hook SHALL add nothing and record nothing

#### Scenario: The store is busy

- **WHEN** the hook cannot read the store within its time limit
- **THEN** it SHALL add nothing, the tool call SHALL go on as it was, and the notice SHALL wait for the queued line

### Requirement: A Claude Code chat in a turn gets its reminder after a tool call

The Claude Code plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Claude desktop app. When that chat holds a name, and a notice that the routing picks for it is unread, still eligible as for any announcement, stored locally, and not yet announced in that chat, the hook SHALL claim it for that chat and add the fixed hint to the running turn as `additionalContext`. It SHALL share that claim with the waiter and the prompt hook, so that each notice is announced once in that chat, as message-delivery says. The hint SHALL be the fixed hint of the prompt hook and the waiter, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the `claude` command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the waiter. The waiter armed at Stop SHALL stay, for an idle chat and for the end of a turn. A waiter that still waits from an earlier Stop while a turn of the user runs SHALL NOT keep a notice from the chat's next step: when its wake reaches a running turn only after that turn, it SHALL leave a chat in a turn to the hook. What that wake does in a running turn is not yet seen. A chat whose process the app stopped has neither hook nor waiter: it waits for the reopener, as "A stopped Claude Code home chat is reopened when the Mac is idle" says, or for the user. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice arrives for `kq` while the Claude Code chat holding `kq/home` is in a turn, and the turn then makes a tool call
- **THEN** the hook SHALL claim the notice for that chat and add the fixed hint for `kq` to the running turn after that call, and the turn SHALL go on (not yet seen)

#### Scenario: Told once

- **WHEN** the hook told a notice in a running turn, and the turn ends with that notice still unread
- **THEN** the waiter armed at that Stop SHALL NOT wake the chat for it, and the notice SHALL stay unread for `inbox`, as after any announcement

#### Scenario: No tool call left

- **WHEN** a notice arrives while the chat writes its last answer, with no further tool call
- **THEN** no hook SHALL tell it in that turn, and the waiter armed at Stop SHALL wake the chat right after the turn

#### Scenario: A waiter from an earlier turn

- **WHEN** a waiter from an earlier Stop still waits, the user starts a turn, a notice arrives, and the turn then makes a tool call
- **THEN** the chat SHALL get the reminder once, at the next step after that tool call, by the waiter's wake or by the hook (not yet seen)

#### Scenario: A chat with no name

- **WHEN** a tool call ends in a Claude Code chat that holds no name
- **THEN** the hook SHALL add nothing and claim nothing

### Requirement: An Orca bot chat in a turn gets its notice at its next step

When a notice for an Orca bot chat comes while that chat is in a turn, the Orca mailroom SHALL deliver it by a way of Orca's own that puts it into the running turn at the chat's next step, without stopping the turn: Orca mail that steers a busy chat, or `orca agent send` with `--now`. Which of the two does so, and how its text shows in the chat, is not yet seen; the way that was seen to do so SHALL be named here before it is built. It SHALL NOT use `--interrupt`, which stops the turn. The text SHALL be the wrapped notice, as in any Orca mail: under Heyfleet's own first line it says who sent it, another agent or Heyfleet itself, so it SHALL NOT pose as the user. It SHALL stay under 10,240 bytes in UTF-8, as an answer of `inbox` does, and SHALL reach Orca's command only as a file, as "Orca plugin is Orca's mailroom" says. An idle chat SHALL get the notice as Orca mail, as today. The notice SHALL count as read once Orca took it, and a refusal, a result that cannot be read and a stop SHALL count as that requirement and "A stopping Orca mailroom ends its delivery" say.

#### Scenario: A bot chat in a turn

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is in a turn
- **THEN** the notice SHALL come into that turn at its next step, and the turn SHALL go on (not yet seen)

#### Scenario: An idle bot chat

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is idle
- **THEN** the notice SHALL come as Orca mail and start a turn there, as today (seen 2026-12-19)

#### Scenario: The text does not pose as the user

- **WHEN** a notice comes into a running turn of an Orca bot chat
- **THEN** its text SHALL start with Heyfleet's own first line and say who sent it, another agent with its address or Heyfleet itself, and never that it comes from the user

#### Scenario: The longest notice

- **WHEN** a notice of the longest text, with the longest addresses, comes into a running turn of an Orca bot chat
- **THEN** the text that Orca gets SHALL be under 10,240 bytes in UTF-8

## MODIFIED Requirements

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the wake SHALL come into the running turn at its next step, as an urgent message of the user can, and SHALL start no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. After that move ended well, it SHALL remove from that queue, each named by its id, every other item whose text is, word for word, a fixed line of the plugin, for any count and any name: an older line of ours, which the line just moved makes needless, because that line counts every unread notice and `inbox` gives them all. It SHALL move or remove nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing: the wake SHALL count as sent, nothing more SHALL be moved or removed, and a line of ours that is still queued starts a turn once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

#### Scenario: Desktop

- **WHEN** the owner sends the first message in a chat of the GitHub Copilot desktop app (opening the chat alone starts no tool server)
- **THEN** the plugin's tools, hooks and skill SHALL load in that chat, calling `whoami`, `send` or `inbox` SHALL need no approval card (through `permissionRequest` allow and `preToolUse` replacing any caller-passed `chat_ticket` with a one-time ticket for `sessionId`), and `friends` and other servers' tools SHALL follow the chat's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card

#### Scenario: Started through Orca computer use

- **WHEN** the GitHub Copilot desktop app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the plugin's tools, hooks and mailroom SHALL run as when the app is started from the Dock

#### Scenario: Notice for an idle chat

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), an idle chat holds `kq/home` (whether loaded or unloaded) with no earlier wake still outstanding for it, the notice has not yet been announced in that chat, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL run `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, carrying only the fixed `heyfleet:` line with the unread count and never the notice text

#### Scenario: Notice for a chat in a turn

- **WHEN** a notice arrives for name `kq` on Copilot under the same conditions, but the chat that holds `kq/home` is in a turn, and the user has a message of their own in that chat's queue
- **THEN** within one minute the fixed line SHALL be sent and moved from the queue into the running turn, no further turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: An older line of ours still waits

- **WHEN** a Copilot chat in a turn has in its queue an older line of ours, whose move failed before, and a message of the user, and a new notice's line is sent and moved into the running turn
- **THEN** the older line SHALL be removed from the queue, by its id, no turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: A removal fails

- **WHEN** the move ended well, and removing an older line of ours fails, gives an answer that cannot be read, or does not answer in time
- **THEN** nothing more SHALL be removed, the wake SHALL count as sent, and the failed removal SHALL NOT be logged

#### Scenario: The line cannot be moved into the turn

- **WHEN** the send ended well, and then the app does not list the chat's queue, lists no item with exactly the fixed line, gives an answer that cannot be read, or does not answer in time, or moving the item fails
- **THEN** nothing more SHALL be sent, moved or removed, the wake SHALL count as sent, and the failed move SHALL NOT be logged

#### Scenario: Send fails

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` definitely fails (for example exits non-zero on an archived chat with "not found", or a spawn error) while this mailroom is still active
- **THEN** one line SHALL be logged, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home` with no earlier wake still outstanding for it, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat, either before `github session send` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed and any `ORCA_` variable other than the computer-use launch variables present (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools, hooks print `{}`, no mailroom, nothing opened in the store)
