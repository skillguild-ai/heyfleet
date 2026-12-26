## MODIFIED Requirements

### Requirement: Claude Code plugin in the desktop app only

The Claude Code plugin SHALL work in Claude Code inside the Claude desktop app only. It SHALL switch itself off, with no tools, no hooks and no mailroom, when it finds it is running in the `claude` command line or inside Orca (any `ORCA_` environment variable present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). Starting the Claude desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its PreToolUse hook SHALL deny `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Grep`, `Glob` and `Bash` calls targeting `~/.heyfleet`, telling the agent to use the heyfleet tools instead. When an update moves a hook's file while a chat is open, that hook fails until the app is opened again, the deny hook too, and then nothing is denied (tested 2026-12-23): so the app is closed for an update. The Codex plugin SHALL follow the same off rule inside Orca and in the Codex command line where Codex lets it tell the difference, and SHALL likewise keep working when the Codex app is started through Orca's computer use.

#### Scenario: Desktop

- **WHEN** the owner opens a Claude Code chat in the Claude desktop app
- **THEN** the agent SHALL have the heyfleet tools, and once the chat holds an identity it SHALL get inbox hints

#### Scenario: Started through Orca computer use

- **WHEN** the Claude desktop app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the agent SHALL have the heyfleet tools and hooks as when the app is started from the Dock

#### Scenario: Inside Orca

- **WHEN** an Orca chat, which runs Claude Code underneath, starts with the Claude Code plugin present (or a desktop chat inherits any other `ORCA_` variable, including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Claude Code plugin, and SHALL NOT start a Claude Code mailroom

#### Scenario: Command line

- **WHEN** the owner runs `claude` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off

#### Scenario: Deny access to ~/.heyfleet

- **WHEN** a Claude Code desktop chat calls `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Grep` or `Glob` on a path or search folder inside `~/.heyfleet`, or `Bash` with a command naming `.heyfleet` as a path segment
- **THEN** the plugin's PreToolUse hook SHALL deny the call and tell the agent to use the heyfleet tools instead

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in the plugin's tool server while a Codex chat is open. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued line of the plugin SHALL wait in a chat: while one waits and does not count as lost (see "A Codex chat that is not loaded is woken too"), no other SHALL be queued to that chat, and the waiting line SHALL count for later notices too, because the turn that it starts reads the whole inbox. Once the line has started a turn, none SHALL be queued again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints.

#### Scenario: Notice for an open Codex chat

- **WHEN** a notice arrives for name `kq` on Codex while the app is open and a chat holds `kq/home`
- **THEN** within one minute the mailroom SHALL queue to that chat one message that starts with `heyfleet:` and names `kq` and its unread count; the app is expected to start a turn with it (seen with a `codex queue` run by hand on 2026-12-19, and with the plugin's own queue wake on 2026-12-20)

#### Scenario: Started through Orca computer use

- **WHEN** the Codex app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the plugin's tools, hooks and mailroom SHALL run as when the app is started from the Dock, and a chat in that app SHALL be able to hold a name and read its inbox

#### Scenario: PreToolUse ticket hook allows three tools only

- **WHEN** the Codex `PreToolUse` hook runs in a desktop app chat with a session id after setup for `whoami`, `send` or `inbox` of `heyfleet` (`mcp__heyfleet__<tool>`) versus `friends`, another server, or a near name
- **THEN** it SHALL allow the call without prompting and attach a one-time `chat_ticket` replacing any caller-supplied value only for those three tools, and SHALL print nothing for `friends`, other servers or near names

#### Scenario: Queue fails

- **WHEN** a notice arrives for name `kq` on Codex and queueing the wake definitely fails (no bundled `codex`, a spawn error or a non-zero exit) while this mailroom is still active
- **THEN** one line SHALL be logged, the notice SHALL stay unread, and the chat SHALL show the hint at its next turn

#### Scenario: Queue times out

- **WHEN** a notice arrives for name `kq` on Codex and queueing the wake times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Queue outcome unknown on signal, output overflow or server close

- **WHEN** `codex queue` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Codex, no chat holds `kq/home`, the fallback is `main`, and a chat holds `main/home`
- **THEN** the chat holding `main/home` SHALL be woken as for its own notice, and no other chat SHALL be told

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Codex underneath starts with the Codex plugin installed (or a chat inherits any `ORCA_` variable other than the computer-use launch variables, including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Codex plugin and SHALL NOT start a Codex mailroom

#### Scenario: Command line

- **WHEN** the owner runs a standalone `codex` command in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off where Codex's parent executable and transcript originator distinguish it from the desktop app (known limits: the app's bundled `codex` run by hand from a terminal, and a desktop chat resumed in a terminal)

#### Scenario: Mailroom takeover before or during queue

- **WHEN** another mailroom takes over after the active Codex mailroom picked notices for a chat, either before `codex queue` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: A second notice while the line still waits

- **WHEN** a wake was queued to a chat, its line has not started a turn yet, and more notices come for that chat, also after 15 minutes, but before the line counts as lost
- **THEN** no second line SHALL be queued, and the turn that the first line starts SHALL read all of them with `inbox`

#### Scenario: The line starts after its notices were read

- **WHEN** a queued line of the plugin starts in a chat that has read all its notices in the meantime
- **THEN** the plugin's prompt hook SHALL stop that prompt before the model runs, and the next notice for that chat SHALL be queued at once

#### Scenario: The user's own prompt is never stopped

- **WHEN** the user writes a prompt that is not, word for word, a line of the plugin, and the chat has no unread notice
- **THEN** the hook SHALL NOT stop it

### Requirement: Antigravity plugin in the desktop app only

The Antigravity plugin SHALL work in chats of Google's Antigravity desktop app only. Its mailroom SHALL run while the app runs, whether or not a chat is open. The plugin SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) whenever any `ORCA_` environment variable is set (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `agy` command line. Starting the Antigravity desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. A notice SHALL reach an idle chat it is for by the path docs/design.md names, with no desktop notification. A lookup failure or a definite send failure SHALL leave the notice unread and eligible for the next-turn hint. When a wake send's outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the sidecar stops — or a mailroom takeover happens during the send, one line SHALL be logged; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a takeover before the send, nothing SHALL be sent, and the notice SHALL stay unread for `inbox` and be counted by later hints. To identify the calling chat and keep a woken chat from waiting for the owner, the plugin's PreToolUse ticket hook SHALL act only on `whoami`, `send` and `inbox` of this plugin's own server (exact lazy `ServerName` and `ToolName`, or exact eager tool names), answering `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules, per Google's docs), and SHALL print nothing for `friends`, other servers or near names. Setup SHALL tell the owner once about allowing `friends` only and how to take that back, and the install ask to the owner SHALL state that the plugin approves its own three tools.

#### Scenario: Desktop

- **WHEN** the owner opens a chat in the Antigravity desktop app
- **THEN** the agent SHALL have the heyfleet tools, and once the chat holds an identity it SHALL get inbox hints

#### Scenario: Started through Orca computer use

- **WHEN** the Antigravity desktop app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the plugin's tools, hooks and mailroom SHALL run as when the app is started from the Dock

#### Scenario: App open, no chat

- **WHEN** the Antigravity app runs with no chat open and a notice arrives for a name on Antigravity
- **THEN** the Antigravity mailroom SHALL pull, check and store it, and it SHALL wait unread for that name

#### Scenario: Idle chat, wake on

- **WHEN** a notice arrives for name `kq` whose Antigravity chat holds `kq/home`, is open and idle, and a wake path works for such a chat
- **THEN** that chat SHALL get the fixed hint without anyone typing

#### Scenario: Idle chat that cannot be woken

- **WHEN** a notice arrives for name `kq` whose Antigravity chat is open and idle, and no wake path works for such a chat (or lookup or the send fails definitely)
- **THEN** no turn SHALL start, and the chat SHALL get the hint at its next turn

#### Scenario: Closed chat

- **WHEN** a notice arrives for name `kq` whose recorded Antigravity chat has been closed while the app runs
- **THEN** no turn SHALL start in that chat, and the notice SHALL stay unread for `kq`

#### Scenario: PreToolUse ticket hook scope and setup notice

- **WHEN** the Antigravity PreToolUse hook sees `call_mcp_tool` for this server's `whoami`, `send` or `inbox` (exact lazy `ServerName` and `ToolName`, or exact eager names) versus `friends`, another server, or a near name
- **THEN** it SHALL answer `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules) only for those three tools and print nothing for every other call; setup SHALL tell the owner about allowing `friends` only and how to take it back, and the install ask SHALL state that the plugin approves its own three tools

#### Scenario: Send outcome unknown

- **WHEN** `agentapi send-message` times out, is terminated by any signal, exceeds the child output limit, or is stopped because the sidecar stops, or a takeover happens during the send
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Antigravity underneath starts with any `ORCA_` environment variable other than the computer-use launch variables set (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Antigravity plugin, and SHALL NOT start an Antigravity mailroom

#### Scenario: Command line

- **WHEN** the owner runs `agy` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the wake SHALL come into the running turn, as an urgent message of the user can, and SHALL start no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. It SHALL move nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing: the wake SHALL count as sent, and the app then starts a turn with it once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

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

#### Scenario: The line cannot be moved into the turn

- **WHEN** the send ended well, and then the app does not list the chat's queue, lists no item with exactly the fixed line, gives an answer that cannot be read, or does not answer in time, or moving the item fails
- **THEN** nothing more SHALL be sent or moved, the wake SHALL count as sent, and the failed move SHALL NOT be logged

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
