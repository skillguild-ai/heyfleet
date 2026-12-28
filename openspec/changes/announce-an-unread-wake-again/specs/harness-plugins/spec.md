## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued line of the plugin SHALL wait in a chat: while one waits and counts neither as lost (see "A Codex chat that is not loaded is woken too") nor as not read (see "A wake that nobody read is announced once more"), no other SHALL be queued to that chat, and the waiting line SHALL count for later notices too, because the turn that it starts reads the whole inbox. Once the line has started a turn, none SHALL be queued again for that chat until it calls `inbox`, except the one line more that "A wake that nobody read is announced once more" gives; after that second line, none SHALL be queued again until the chat calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints.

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

- **WHEN** a wake was queued to a chat, its line has not started a turn yet, and more notices come for that chat, also after 15 minutes, but before the line counts as lost or as not read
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

### Requirement: A Codex chat that is not loaded is woken too

Codex starts a queued message only in a chat that the ChatGPT app has loaded. On macOS, when a queued line has waited 30 seconds in a chat, the Codex mailroom SHALL load that chat once for that line, by opening the link `codex://threads/<chat id>` in the background. It SHALL do so only while the chat still has an unread notice, and only when that chat had no prompt, made no `inbox` call and took no name in the last 5 minutes: until then the chat can be busy with a turn, after which the line starts by itself. Right before it opens a chat, it SHALL ask which app is in front, and how long nobody has used the keyboard or the mouse. While ChatGPT is in front or does not run, while somebody used either in the last 5 seconds, or while a question gets no clear answer, it SHALL open nothing and ask again later. ChatGPT can bring itself to the front when it gets the link. When it is in front within 3 seconds after the opening, the mailroom SHALL at once bring back the app that was in front before, and SHALL do so at most once for each opening. It SHALL move nothing once those 3 seconds are over, when somebody used the keyboard or the mouse since it asked for the 5 seconds without input, when another app than ChatGPT is in front, when the Mac was locked at the opening (the login window or the screen saver was in front), or when a question gets no clear answer. None of this SHALL need a permission of macOS, and wakes for other chats SHALL go on meanwhile. It SHALL open at most one chat in 30 seconds. A chat id that is not a UUID SHALL never be opened. A first line whose start was not seen SHALL count as not read 5 minutes after it was queued or after its chat was opened for it, whichever is later, as "A wake that nobody read is announced once more" says. A line that has not started one hour after its chat was opened, or one hour after it was queued when its chat was never opened, SHALL count as lost, so that a later notice can queue a new one. A clock that is set back once SHALL NOT make any of these times more than three times as long. A failed open SHALL be logged in one line and not repeated for that line. Only the mailroom that holds the lease SHALL open a chat.

#### Scenario: The chat was not opened since the app started

- **WHEN** a notice comes for a name whose Codex chat was not opened since the ChatGPT app started, a Codex mailroom runs, another app is in front, and nobody has used the keyboard or the mouse for 5 seconds
- **THEN** the mailroom SHALL queue the line, open that chat in the background once after 30 seconds, and the app is expected to start the turn (seen on 2026-12-22 with the link opened by hand)

#### Scenario: The line starts by itself

- **WHEN** the queued line starts a turn in its chat within 30 seconds
- **THEN** that chat SHALL NOT be opened

#### Scenario: A busy chat

- **WHEN** a line is queued to a chat whose last prompt is less than 5 minutes old, so that a turn can still be running
- **THEN** that chat SHALL NOT be opened before those 5 minutes are over

#### Scenario: ChatGPT is in front

- **WHEN** a line has waited 30 seconds in a chat that is not loaded, and the user has ChatGPT in front
- **THEN** nothing SHALL be opened, and the chat SHALL be opened later, once another app is in front, if the line still waits and is still needed

#### Scenario: The notices were read in another way

- **WHEN** a line waits in a chat that is not loaded, and none of the chat's notices is unread any more
- **THEN** that chat SHALL NOT be opened

#### Scenario: The line never starts and its chat is never opened

- **WHEN** a second queued line (the one line more after a first that was not read) has not started an hour after it was queued, for example because the user deleted it, and its chat was not opened because ChatGPT stayed in front or the chat was in use all the time
- **THEN** the next notice for that chat SHALL be queued as a new line

#### Scenario: The line starts in a chat that lost its name

- **WHEN** a line waits in a chat, another chat takes over that chat's name, and the line then starts
- **THEN** the hook SHALL stop it, and once the first chat has a new name, a notice for it SHALL be queued at once

#### Scenario: Somebody works at the Mac

- **WHEN** a line has waited 30 seconds in a chat that is not loaded, and somebody types or uses the mouse
- **THEN** nothing SHALL be opened, and the chat SHALL be opened in the next pause of 5 seconds, if the line still waits and is still needed

#### Scenario: ChatGPT comes to the front by itself

- **WHEN** the mailroom has opened a chat while another app was in front, ChatGPT is in front within 3 seconds, and nobody has used the keyboard or the mouse meanwhile
- **THEN** the app that was in front before SHALL be brought back to the front, once

#### Scenario: The user went on in the meantime

- **WHEN** ChatGPT is in front after the mailroom has opened a chat, and somebody has used the keyboard or the mouse since the mailroom asked for the 5 seconds without input, also shortly before the opening itself
- **THEN** no app SHALL be moved

#### Scenario: ChatGPT stays behind, or a third app comes forward

- **WHEN** ChatGPT is not in front in the 3 seconds after the opening
- **THEN** no app SHALL be moved

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat, or once more as "A wake that nobody read is announced once more" says. When that chat is in a turn, the wake SHALL come into the running turn, as an urgent message of the user can, and SHALL start no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. It SHALL move nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing: the wake SHALL count as sent, and the app then starts a turn with it once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox`, except the one wake more that "A wake that nobody read is announced once more" gives; after that second wake, none until the chat calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, the notice stays unread, and it is announced once more as "A wake that nobody read is announced once more" says. No desktop notification SHALL be shown.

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

## ADDED Requirements

### Requirement: A wake that nobody read is announced once more

In GitHub Copilot and Codex a wake can go out and still lead to no read: right after the app was started, the woken turn came without Heyfleet's tools (Copilot) or without its hooks (Codex), and the Copilot app once dropped a line that it had taken (all seen on 2026-12-25). A wake SHALL count as read once its chat calls `inbox`. When a first wake went out (in Copilot, `github session send` ended well; in Codex, `codex queue` ended well), and the chat has not called `inbox` 5 minutes later, and a notice of that wake is still unread, the mailroom SHALL wake that chat once more, in the same way as the first time, with the fixed line and the count of all the chat's unread notices then. In Codex the 5 minutes SHALL count from the moment the line started a turn; when no start was seen, from the moment it was queued or its chat was opened for it, whichever is later. A notice that came for that chat in those 5 minutes SHALL wait for that second wake and be counted in it. The second wake SHALL check, as the first does, that the app runs and has run long enough, and SHALL go only to the chat that the routing picks then. Each notice SHALL be counted in at most two wakes of one chat. A wake whose outcome is uncertain (a time limit, a signal, too much output, a stop, or a lost lease) SHALL NOT be announced again. After a second wake, none SHALL go to that chat until it calls `inbox` or 15 minutes have passed; then a notice that no wake has counted yet SHALL wake the chat as a first wake. A notice that is still unread after its second wake SHALL stay unread for the chat's `inbox`, as today. Antigravity, Claude Code and Orca SHALL stay as they are.

#### Scenario: The first wake came too early

- **WHEN** a notice wakes a Copilot chat 25 seconds after the app started, the woken turn has none of Heyfleet's tools, and the chat does not call `inbox`
- **THEN** 5 minutes after the first wake went out, the mailroom SHALL wake that chat once more with the fixed line

#### Scenario: A notice behind an unread wake

- **WHEN** a first wake went out to a chat, the chat has not called `inbox`, and a second notice comes for that chat 2 minutes later
- **THEN** that notice SHALL wake the chat 5 minutes after the first wake, in the second wake, and its count SHALL include both notices; it SHALL NOT wait 15 minutes

#### Scenario: Never a third time

- **WHEN** a chat has had two wakes for a notice and still does not call `inbox`, and no other notice comes
- **THEN** that chat SHALL get no further wake for that notice, at any time, and the notice SHALL stay unread for `inbox`

#### Scenario: A chat that reads gets no second wake

- **WHEN** a chat calls `inbox` within 5 minutes after its first wake went out
- **THEN** it SHALL get no second wake for those notices, and a later notice SHALL wake it at once as a first wake

#### Scenario: An uncertain wake is not repeated

- **WHEN** the outcome of a first wake is uncertain (its time limit ran out, it was stopped, or the lease was lost while it was sent)
- **THEN** that chat SHALL get no second wake for its notices, as today

#### Scenario: A Codex line that started without hooks

- **WHEN** a Codex line was queued to a chat, no start of it was seen because the chat's hooks did not run, and the chat does not call `inbox`
- **THEN** 5 minutes after the line was queued or its chat was opened for it, whichever is later, one more line SHALL be queued to that chat, and none after it until the chat calls `inbox` or 15 minutes have passed

#### Scenario: A Codex line that started but was not read

- **WHEN** a Codex line started a turn in its chat, and the chat does not call `inbox`
- **THEN** 5 minutes after the start, one more line SHALL be queued to that chat
