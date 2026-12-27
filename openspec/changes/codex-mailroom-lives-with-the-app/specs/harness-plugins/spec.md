## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued line of the plugin SHALL wait in a chat: while one waits and does not count as lost (see "A Codex chat that is not loaded is woken too"), no other SHALL be queued to that chat, and the waiting line SHALL count for later notices too, because the turn that it starts reads the whole inbox. Once the line has started a turn, none SHALL be queued again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints.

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

- **WHEN** `codex queue` is terminated by any signal, exceeds the child output limit, or is stopped because the process that runs the mailroom stops (the app closed that tool server, or the background process ends)
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Codex, no chat holds `kq/home`, the fallback is `main`, and a chat holds `main/home`
- **THEN** the chat holding `main/home` SHALL be woken as for its own notice, and no other chat SHALL be told

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Codex underneath starts with the Codex plugin installed (or a chat inherits any `ORCA_` variable other than the computer-use launch variables, including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Codex plugin and SHALL NOT start a Codex mailroom or its background process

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

#### Scenario: The mailroom outlives the chats

- **WHEN** the Codex app still runs but has unloaded every chat with the plugin (for example 3 hours after the last of them went off screen), and a notice arrives for name `kq` while a chat holds `kq/home`
- **THEN** the mailroom's background process SHALL still pull the notice and wake that chat, loading it as "A Codex chat that is not loaded is woken too" says

#### Scenario: The first tool server of a run

- **WHEN** the first tool server of the plugin starts in the app and no background process runs
- **THEN** it SHALL start the background process before it takes the lease itself, the background process SHALL hold the mailroom, and the tool server SHALL stay a standby

#### Scenario: The process run by hand

- **WHEN** the plugin's background process is started in any other way than by a tool server of the plugin that asked for it, or for another process than the app's own bundled `codex app-server`
- **THEN** it SHALL end at once, open nothing of Heyfleet and start no mailroom

#### Scenario: A wake fails while no chat with the plugin is loaded

- **WHEN** the background process's `codex queue` for a chat failed, had an uncertain outcome, or lost the lease, or its opening of a chat failed, and no tool server of the plugin runs
- **THEN** the store SHALL keep, for each notice and chat concerned, only the kind of the outcome and its time; the next tool server that runs SHALL write the line that is promised for that outcome to its log once and delete those rows; when that write fails, the rows SHALL stay for the next tool server; two tool servers that run at once SHALL write it once; rows that no tool server wrote SHALL be deleted after 7 days

#### Scenario: Two tool servers start at once

- **WHEN** two tool servers of the plugin start at the same time in the app and neither finds the background process running
- **THEN** at most one background process SHALL be started, and at most one mailroom SHALL be active

#### Scenario: The app quits or its app-server ends

- **WHEN** the app's `codex app-server` that the background process belongs to ends, because the app quit or the app-server crashed
- **THEN** the background process SHALL stop its waker and its mailroom, release the lease and end within a few seconds, and a `codex queue` still in flight SHALL count as an uncertain outcome

#### Scenario: The background process stops by itself

- **WHEN** the background process crashes or is killed while a tool server of the plugin still runs
- **THEN** that tool server SHALL take over the mailroom within one minute, as a standby does, SHALL start a new background process within two minutes, and SHALL give the lease to it once it runs

#### Scenario: A plugin update while the background process runs

- **WHEN** the plugin is updated while the background process of an older version runs, and a tool server of the new version starts
- **THEN** no second background process SHALL stay running, at most one mailroom SHALL be active, and the older process SHALL end with its `codex app-server`, so that none of it runs after the app is started again
