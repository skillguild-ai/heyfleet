## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. A notice not yet announced in a chat SHALL get a line in the next round, also when an earlier line of the plugin has started a turn there, and also when that chat has not called `inbox` since: no line SHALL wait for a read. While a line of the plugin still waits in that chat (queued, not yet seen starting, not lost, and less than 5 minutes past its queueing or the opening of its chat for it), no other line of the plugin SHALL be queued there: that line counts for every unread notice, because the turn it starts reads the whole inbox, so a notice that comes meanwhile SHALL be announced by it and owe its retry from it. The one retry that "A wake that nobody read is retried once" gives comes on top. A line SHALL be added at the end of the chat's queue, behind every line and message queued there before it; Codex starts it only once the chat is idle, so a line SHALL never stop a running turn or go ahead of an earlier one. So a chat can get more lines than its notices need: the turn of the first one reads the whole inbox, and the prompt hook stops each later line that finds nothing unread, before the model runs. A later line that still finds unread notices, for example after a partial read, starts a turn of its own, which costs one more turn of that chat's AI. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs. The hook SHALL take the start of a line of the plugin for the start of the oldest line with exactly that text that has not started yet, since Codex starts queued messages in order; the start of one line SHALL change nothing for another line. A first queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A first queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. For the queue of a retry, "A wake that nobody read is retried once" says what follows its failure, its uncertain outcome or a takeover. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own and no retry, stay unread for that chat's `inbox`, and be counted by later hints.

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

- **WHEN** a notice arrives for name `kq` on Codex and queueing its first wake definitely fails (no bundled `codex`, a spawn error or a non-zero exit) while this mailroom is still active
- **THEN** one line SHALL be logged, the notice SHALL stay unread, and the chat SHALL show the hint at its next turn

#### Scenario: Queue times out

- **WHEN** a notice arrives for name `kq` on Codex and queueing its first wake times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Queue outcome unknown on signal, output overflow or server close

- **WHEN** `codex queue` of a first line is terminated by any signal, exceeds the child output limit, or is stopped because the process that runs the mailroom stops (the app closed that tool server, or the background process ends)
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

- **WHEN** a line was queued to a chat, it has not started a turn yet, and another notice comes for that chat
- **THEN** no second line SHALL be queued while the first one waits; the turn that the first line starts reads both notices with `inbox`, and the second notice owes its retry from the first line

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

Codex starts a queued message only in a chat that the ChatGPT app has loaded. On macOS, when a queued line has waited 30 seconds in a chat, the Codex mailroom SHALL load that chat once for that line, by opening the link `codex://threads/<chat id>` in the background. A newer line SHALL NOT move that time: the oldest line that waits for an opening decides, also when a later queue fails or its outcome is uncertain. One opening SHALL count for every line of that chat that waits for one then; a line queued after it SHALL get its own. It SHALL do so only while the chat still has an unread notice, and only when that chat had no prompt, made no `inbox` call and took no name in the last 5 minutes: until then the chat can be busy with a turn, after which the line starts by itself. Right before it opens a chat, it SHALL ask which app is in front, and how long nobody has used the keyboard or the mouse. While ChatGPT is in front or does not run, while somebody used either in the last 5 seconds, or while a question gets no clear answer, it SHALL open nothing and ask again later. ChatGPT can bring itself to the front when it gets the link. When it is in front within 3 seconds after the opening, the mailroom SHALL at once bring back the app that was in front before, and SHALL do so at most once for each opening. It SHALL move nothing once those 3 seconds are over, when somebody used the keyboard or the mouse since it asked for the 5 seconds without input, when another app than ChatGPT is in front, when the Mac was locked at the opening (the login window or the screen saver was in front), or when a question gets no clear answer. None of this SHALL need a permission of macOS, and wakes for other chats SHALL go on meanwhile. It SHALL open at most one chat in 30 seconds. A chat id that is not a UUID SHALL never be opened. A first line that went out and whose start was not seen SHALL be due for its retry 5 minutes after it was queued or after its chat was opened for it, whichever is later, as "A wake that nobody read is retried once" says. A line that has not started one hour after its chat was opened, or one hour after it was queued when its chat was never opened, SHALL count as lost: its chat SHALL no longer be opened for it, and Heyfleet SHALL forget the line once it has no retry left. Its retry, when it has one, SHALL still come. No later notice waits for it. A clock that is set back once SHALL NOT make any of these times more than three times as long. A failed open SHALL be logged in one line and not repeated for that line. Only the mailroom that holds the lease SHALL open a chat.

#### Scenario: The chat was not opened since the app started

- **WHEN** a notice comes for a name whose Codex chat was not opened since the ChatGPT app started, a Codex mailroom runs, another app is in front, and nobody has used the keyboard or the mouse for 5 seconds
- **THEN** the mailroom SHALL queue the line, open that chat in the background once after 30 seconds, and the app is expected to start the turn (seen on 2026-12-22 with the link opened by hand)

#### Scenario: Lines in a row

- **WHEN** a line was queued to a chat that is not loaded at minute 0, the chat could not be opened for it yet (ChatGPT stayed in front), the line did not start, and a later line is queued to that chat at minute 6
- **THEN** that chat SHALL be opened once, as soon as it may be, for both lines; the later line SHALL NOT move that opening later, and a line queued after that opening SHALL get an opening of its own 30 seconds after it was queued, at the earliest 30 seconds after the last opening

#### Scenario: A later queue fails

- **WHEN** a line waits for the opening of a chat that is not loaded, and a later queue to that chat definitely fails or has an uncertain outcome
- **THEN** the chat SHALL still be opened for the earlier line as soon as it may be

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

- **WHEN** a queued line that is not due for a retry (the line of a retry, or a first line whose outcome was uncertain) has not started an hour after it was queued, for example because the user deleted it, and its chat was not opened because ChatGPT stayed in front or the chat was in use all the time
- **THEN** its chat SHALL not be opened for it any more, and a notice for that chat, before or after that hour, SHALL be queued as a new line in the next round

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

### Requirement: Copilot's mailroom in the Orca plugin

While Orca is open and its heyfleet plugin is on, the plugin SHALL also serve GitHub Copilot on this Mac: it SHALL run Copilot's mailroom and wake Copilot's chats, so that they are woken also when no Copilot chat is loaded. It SHALL do so only while Copilot is set up (its identity, settings and recorded Node are there) and the heyfleet plugin is switched on in Copilot, and SHALL do nothing for Copilot otherwise. It SHALL NOT need the set-up of Orca itself, and SHALL ask Orca for no access beyond what the Orca plugin already has. Copilot's lease SHALL decide between this mailroom and the one of a loaded chat, as it does between two loaded chats; when the work passes from one to the other, no notice SHALL be lost and none announced twice in a chat, except by the one retry of "A wake that nobody read is retried once", which the two share: whichever holds the lease when it is due sends it, once. The wake SHALL be the same as from a loaded chat, with the same limits and outcomes, except that right before it would try one it SHALL look whether the GitHub Copilot app itself runs. While the app does not run, or was opened only seconds ago, nothing SHALL be sent, nothing SHALL open the app, and the try SHALL NOT be used up. A failure on the Copilot side SHALL NOT stop or slow Orca's own mailroom or the reopening of Claude Code chats. When Copilot is not set up, or its set-up or its plugin is removed later, the plugin SHALL say so at most once in its log.

#### Scenario: Wake with no Copilot chat loaded

- **WHEN** Orca is open with the plugin on, Copilot is set up and its app runs with no chat loaded, and a notice arrives for name `kq`, whose chat holds `kq/home`
- **THEN** within one minute that chat SHALL be woken once, with the fixed line of the Copilot plugin, and once more only as "A wake that nobody read is retried once" says

#### Scenario: A Copilot chat loads

- **WHEN** a Copilot chat loads while the Orca plugin runs Copilot's mailroom
- **THEN** there SHALL still be one active Copilot mailroom, that chat's tools SHALL work, and a notice already announced in a chat SHALL NOT be announced in it again, except by the one retry of "A wake that nobody read is retried once"

#### Scenario: The last Copilot chat goes

- **WHEN** the app unloads the last Copilot chat, whose tool server ran the mailroom, while Orca is open with the plugin on
- **THEN** the Orca plugin SHALL become Copilot's mailroom, and a notice that arrives after the chat went SHALL wake its chat within one minute, once, and once more only as "A wake that nobody read is retried once" says

#### Scenario: Copilot app closed

- **WHEN** a notice for a Copilot chat arrives while Orca is open with the plugin on and the GitHub Copilot app is closed
- **THEN** nothing SHALL be sent and nothing SHALL open the app, and after the app is opened again the chat SHALL be woken within one minute

#### Scenario: Copilot not set up or removed

- **WHEN** Copilot is not set up on this Mac, or its set-up is deleted or its heyfleet plugin uninstalled while Orca is open
- **THEN** the plugin SHALL run nothing for Copilot (from a few seconds after a removal), SHALL create no file for it, and SHALL say so at most once in its log

#### Scenario: Copilot switched on or set up anew

- **WHEN** Copilot is set up or its heyfleet plugin switched on while Orca is open, or its set-up is replaced by another one
- **THEN** within a few seconds the plugin SHALL run Copilot's mailroom on the set-up that is there now, and no longer on the old one

#### Scenario: Trouble on the Copilot side

- **WHEN** Copilot's mailroom in the Orca plugin crashes, does not start or hangs, or its log cannot be read
- **THEN** Orca's own mailroom SHALL go on as before, and Copilot's SHALL be started again when its process has ended

### Requirement: A clock that was set back does not hold wakes for long

No wake of the Codex or the GitHub Copilot mailroom waits for a read; a notice that comes while a line of ours still waits in its chat is announced by that line. The 5 minutes after which a wake that nobody read is retried (see "A wake that nobody read is retried once"), and the hour after which a Codex line counts as lost, SHALL each count as passed when the clock is that far or more away from the time they count from, before or after it. So a clock that is set back once SHALL NOT make either more than three times as long.

#### Scenario: The clock goes back a day

- **WHEN** a first wake went out to a chat, it has not called `inbox`, and the clock is then set back by a day
- **THEN** the mailroom SHALL send its retry in the next round, while its notices are still eligible

#### Scenario: A small correction of the clock

- **WHEN** a first wake went out to a chat less than 5 minutes ago, it has not called `inbox`, and the clock is then set back by some seconds
- **THEN** its retry SHALL still wait for the rest of its 5 minutes

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. One tool is the exception to "no tools": Copilot reads the start tool `heyfleet_start_tools` of "Copilot starts Heyfleet's tools again when the agent asks" from the plugin's files before any of the plugin's code runs, so it may list that tool where the plugin is off, and when an agent calls it there, Copilot starts the extension's process before any check of Heyfleet can run. That process SHALL then call none of the chat's controls for its tool servers, start no server, open nothing in the store and run no mailroom, and SHALL only answer that Heyfleet is off in this chat and that no server was started; it may stay until Copilot unloads that chat. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools, that its start tool `heyfleet_start_tools` runs with no approval card while Copilot still decides whether the tool's extension may launch, and that it leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat, or for the one retry that "A wake that nobody read is retried once" gives. When that chat is in a turn, the wake SHALL come into the running turn, as an urgent message of the user can, and SHALL start no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. It SHALL move nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing: the wake SHALL count as sent, and the app then starts a turn with it once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. A notice not yet announced in a chat SHALL get a wake in the next round, also when that chat has not called `inbox` since an earlier wake: no wake SHALL wait for a read, only for a line of ours that still waits in that chat's queue, as "A wake that nobody read is retried once" says. The one retry that "A wake that nobody read is retried once" gives comes on top. So a chat can be woken more often than it reads, and each wake that starts a turn costs one turn of that chat's AI. A wake for another chat of the same name SHALL NOT wait for it. A first send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A first send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. For the send of a retry, "A wake that nobody read is retried once" says what follows its failure, its uncertain outcome or a takeover. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own and no retry, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, the notice stays unread, and it is retried once as "A wake that nobody read is retried once" says. No desktop notification SHALL be shown.

#### Scenario: Desktop

- **WHEN** the owner sends the first message in a chat of the GitHub Copilot desktop app (opening the chat alone starts no tool server)
- **THEN** the plugin's tools, hooks and skill SHALL load in that chat, calling `whoami`, `send` or `inbox` SHALL need no approval card (through `permissionRequest` allow and `preToolUse` replacing any caller-passed `chat_ticket` with a one-time ticket for `sessionId`), calling the start tool `heyfleet_start_tools` SHALL need no approval card either (through its `skipPermission`), and `friends` and other servers' tools SHALL follow the chat's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card

#### Scenario: Started through Orca computer use

- **WHEN** the GitHub Copilot desktop app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the plugin's tools, hooks and mailroom SHALL run as when the app is started from the Dock

#### Scenario: Notice for an idle chat

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), an idle chat holds `kq/home` (whether loaded or unloaded), the notice has not yet been announced in that chat, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL run `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, carrying only the fixed `heyfleet:` line with the unread count and never the notice text

#### Scenario: Notice for a chat in a turn

- **WHEN** a notice arrives for name `kq` on Copilot under the same conditions, but the chat that holds `kq/home` is in a turn, and the user has a message of their own in that chat's queue
- **THEN** within one minute the fixed line SHALL be sent and moved from the queue into the running turn, no further turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: The line cannot be moved into the turn

- **WHEN** the send ended well, and then the app does not list the chat's queue, lists no item with exactly the fixed line, gives an answer that cannot be read, or does not answer in time, or moving the item fails
- **THEN** nothing more SHALL be sent or moved, the wake SHALL count as sent, and the failed move SHALL NOT be logged

#### Scenario: Send fails

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` of its first wake definitely fails (for example exits non-zero on an archived chat with "not found", or a spawn error) while this mailroom is still active
- **THEN** one line SHALL be logged, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` of its first wake times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` of a first wake is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home`, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat, either before `github session send` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed and any `ORCA_` variable other than the computer-use launch variables present (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, except that Copilot may list the start tool `heyfleet_start_tools`, whose call starts no server and only answers that Heyfleet is off; it SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools except that Copilot may list the start tool `heyfleet_start_tools`, whose call starts no server and only answers that Heyfleet is off; hooks print `{}`, no mailroom, nothing opened in the store)

#### Scenario: The start tool where the plugin is off

- **WHEN** an agent calls `heyfleet_start_tools` in the `copilot` command line, or in a chat of an app started with a non-launch `ORCA_` variable
- **THEN** Copilot may start the extension's process for the call, and that process SHALL call none of the chat's controls for its tool servers, start no server, open nothing in the store, run no mailroom, and answer that Heyfleet is off in this chat and that no server was started

## ADDED Requirements

### Requirement: A wake that nobody read is retried once

In GitHub Copilot and Codex a wake can go out and still lead to no read: right after the app was started, the woken turn came without Heyfleet's tools (Copilot) or without its hooks (Codex), and the Copilot app once took a line that started no turn at all (all seen on 2026-12-25). In these two apps a first wake that went out SHALL be retried once when no read of its chat follows within 5 minutes. A first wake went out when `github session send` (Copilot) or `codex queue` (Codex) ended well while the mailroom still held the lease that it sent under. A read SHALL be an `inbox` call that Heyfleet ties to the receiving chat. A call that Heyfleet answers without knowing which chat calls SHALL NOT count, for example in Codex when its hooks did not run. In Copilot the 5 minutes SHALL count from the end of the send. In Codex they SHALL count from the moment the line started a turn. When no start was seen, they SHALL count from the moment the line was queued or its chat was opened for it, whichever is later.

A notice SHALL owe a retry from its first wake that went out until a retry counts for it, and only while it is still eligible as for any announcement (unread, unexpired, and from a friend or a report of Heyfleet itself) and routed to that same chat. The notices of a chat SHALL share one retry: it SHALL be due 5 minutes after the earliest first wake of a notice that still owes one, and it SHALL count as the retry of every notice of that chat whose first wake went out by then. When no notice owes a retry, there SHALL be no retry. The retry SHALL be sent in the same way as a first wake, with the fixed line and the count of all the chat's unread notices. In Codex the retry's line SHALL end with one more word, `Again.`, after the fixed line, so that the prompt hook can tell it from a first line also when both name the same count; the hook SHALL still take the fixed line of the versions before as a line of ours. In Copilot the retry's line SHALL be the fixed line itself. A notice that comes for that chat in those 5 minutes, and that was not yet announced there, SHALL wake it at once as a first wake; it SHALL NOT wait for the retry. At most one line of the plugin SHALL wait in a chat's queue at a time, and it counts for every unread notice, because the turn it starts reads the whole inbox. So in Codex, while a line of ours still waits in that chat (queued, not yet seen starting, not lost, and less than 5 minutes past its queueing or the opening of its chat for it), no other line SHALL be queued there, also not the retry's: a notice that comes meanwhile is announced by that line and owes its retry from it, and a retry that falls due meanwhile goes in the first round after that line started or stopped waiting. In GitHub Copilot a line SHALL be sent at once when none of ours waits, and not while one waits. A Copilot line of ours SHALL count as waiting from its send until the queue check shows that our line is not in the queue (as in an idle chat, where the send starts a turn at once, or a chat with no live session), or the move into the running turn is confirmed, or the chat reads its inbox, or the shared retry is due; a notice that comes meanwhile is announced by it and owes its retry from it. Accepted limit (maintainer, 2026-12-28): when the queue or the answer of the move cannot be read, a new notice's reminder can wait for that line or for the retry. No later wake and no new notice SHALL move that due time later. The retry SHALL go out as one wake, with the count of all unread notices. A notice that is unread and not yet announced in a chat when a round selects its wake SHALL be first announced in that round's wake, also when that wake is a retry; the next retry SHALL then be due 5 minutes after that wake at the latest, as for any first wake. So each notice SHALL cause at most two wakes of one chat: its first announcement, and at most one retry. A later wake that another notice causes MAY count it in its number.

The retry SHALL check, as a first wake does, that the app runs and has run long enough, that the mailroom holds the lease, and which chat the routing picks. Its use SHALL be recorded before it is sent, so that a crash, a stop or a takeover never leads to a third wake for those notices. A first wake whose outcome was uncertain SHALL NOT be retried: a time limit, a signal, too much output, a stop, or a lease lost before or while it was sent. An `inbox` call that Heyfleet ties to the chat SHALL cancel the retry from the moment the first wake is recorded, before its send, also when that send then ends well. A notice not yet announced SHALL then get its wake in the next round, in Codex by the first line while that line still waits. A stop or a takeover during the send of a first wake leaves no retry. A first wake that went out and was recorded as such keeps its retry when the work passes to another mailroom: Copilot's mailrooms share it, and whichever holds the lease when it is due SHALL send it, once.

After a retry, whatever its outcome, a notice not yet announced in that chat SHALL get its wake in the next round, as after any wake. After a retry whose outcome is uncertain, its notices SHALL get no hint of their own and no further attempt; that retry may have reached the chat, so the chat may have been told twice. After a retry that definitely failed, the notices first announced in it SHALL be released for the hint, as after a failed first wake: the next turn, or in Copilot the next session start. The notices of the first wake SHALL keep their claim and get no hint of their own. None of them SHALL be tried a third time. A retry that definitely failed, one whose outcome is uncertain, and one stopped by a lost lease SHALL each be logged in one line, as a first wake is; in Codex the background process keeps that line for the next tool server, with every notice of the retry. A new notice SHALL wake the chat in the next round. Each retry that starts a turn costs one more turn of that chat's AI. In Codex, so that no reminder waits, a line for a new notice can be queued once our earlier line started, or behind a line of ours whose start was not seen after 5 minutes: one more line of the plugin, and, when it finds unread notices, one more turn. No line stops a running turn or goes ahead of an earlier one. Antigravity, Claude Code and Orca SHALL stay as they are.

#### Scenario: The first wake came too early

- **WHEN** a notice wakes a Copilot chat 25 seconds after the app started, the woken turn has none of Heyfleet's tools, and no read of that chat follows
- **THEN** 5 minutes after the first wake went out, the mailroom SHALL wake that chat once more with the fixed line

#### Scenario: A notice behind an unread wake

- **WHEN** notice A woke a chat at minute 0, no read follows, and notice B comes for that chat at minute 2
- **THEN** B SHALL wake the chat at minute 2 as a first wake, in Codex with a line of its own once A's line started, or by A's line while that line still waits; one retry SHALL come at minute 5, for A and B, counting what is unread then

#### Scenario: A stream of notices

- **WHEN** first wakes go out to a chat at minutes 0, 4, 8 and 12, one for each new notice, and nobody reads
- **THEN** the retries SHALL come at minute 5, for the first two, and at minute 13, for the last two, and never later

#### Scenario: A notice just before a retry

- **WHEN** notice A woke a chat at minute 0, no read follows, and notice B comes just before the round at minute 5 that selects A's retry
- **THEN** B SHALL be first announced in that retry, and if nobody reads, B's retry SHALL come at minute 10

#### Scenario: A notice just after a retry

- **WHEN** notice A woke a chat at minute 0, its retry was selected at minute 5, and notice B comes just after that round
- **THEN** B SHALL get its own first wake in the next round, and its retry 5 minutes after that wake

#### Scenario: Never a third wake for a notice

- **WHEN** in Copilot A woke a chat at minute 0, B woke it at minute 2, the retry for both went out at minute 5, nobody reads, and notice C comes at minute 21
- **THEN** C SHALL wake the chat at minute 21 with the count 3, and if nobody reads, C's retry at minute 26 SHALL count 3 too; A and B SHALL cause no wake after minute 5

#### Scenario: The notice of the first wake is gone

- **WHEN** notice A woke a chat at minute 0, no read follows, and before minute 5 A expired or now routes to another chat
- **THEN** there SHALL be no retry, and a notice that comes later SHALL wake the chat at once as a first wake

#### Scenario: The later wake is not sent

- **WHEN** notice A woke a chat at minute 0, no read follows, and the first wake of notice B at minute 2 had an uncertain outcome or definitely failed
- **THEN** A's retry SHALL come at minute 5 as before; B SHALL get no retry of its own, and after a definite failure B SHALL be released for the hint

#### Scenario: A new notice after a retry

- **WHEN** in Copilot notice A woke a chat at minute 0, its retry went out at minute 5, nobody reads, and notice C comes at minute 7
- **THEN** C SHALL wake the chat at minute 7

#### Scenario: A Codex line never goes ahead

- **WHEN** a Codex chat is in a turn, a line of the plugin or a message of the user waits in its queue, and a new notice comes for that chat
- **THEN** its line SHALL be added at the end of that queue with `codex queue`, and the running turn SHALL NOT be stopped; Codex starts queued messages one by one, in order, once the chat is idle (read in its source on 2026-12-28)

#### Scenario: A report of Heyfleet itself

- **WHEN** a report of Heyfleet itself (for example that nobody read a notice) is the only unread message that woke a Copilot chat, and no read follows
- **THEN** 5 minutes after that wake went out, the mailroom SHALL retry it once, as for a notice

#### Scenario: A read during the queue

- **WHEN** `codex queue` of a first line is still running, the chat calls `inbox` meanwhile, and the queue then ends well
- **THEN** there SHALL be no retry for that line

#### Scenario: A read in time

- **WHEN** a Copilot chat calls `inbox` within 5 minutes after its first wake went out, also when it reads only one of several notices
- **THEN** it SHALL get no retry for those notices, and a later notice SHALL wake it at once as a first wake

#### Scenario: A refused call is no read

- **WHEN** a woken Codex chat calls `inbox` and Heyfleet answers that the plugin's hooks did not run in this chat
- **THEN** that call SHALL NOT count as a read, and the retry SHALL follow as if no call was made

#### Scenario: A read while a Codex line waits

- **WHEN** a first Codex line waits in its chat's queue, and the chat calls `inbox` before the line starts
- **THEN** there SHALL be no retry for that line, and a notice not yet announced SHALL be announced by the waiting line, with no line of its own while it waits, and owe its retry from it

#### Scenario: An uncertain first wake

- **WHEN** a first wake timed out, was stopped, or the lease was lost or taken over while it was sent
- **THEN** that chat SHALL get no retry for its notices

#### Scenario: Copilot's mailroom changes hands

- **WHEN** a first wake went out from a loaded chat's tool server, that chat unloads, and the Orca plugin takes over Copilot's mailroom before the retry is due
- **THEN** the Orca plugin SHALL send the retry once when it is due, and no mailroom SHALL send it a second time

#### Scenario: The retry fails

- **WHEN** A's first wake went out, nobody read it, notice B came in the round in which the retry was due, so that the retry is B's first announcement, and the retry then definitely fails
- **THEN** B SHALL be released for the hint at the chat's next turn or session start, A SHALL get no hint of its own, neither SHALL be tried again, and a new notice SHALL wake the chat in the next round

#### Scenario: A Codex line that started without hooks

- **WHEN** a first Codex line went out, no start of it was seen because the chat's hooks did not run, and no read follows
- **THEN** 5 minutes after the line was queued or its chat was opened for it, whichever is later, one more line SHALL be queued to that chat

#### Scenario: A Codex line that started but was not read

- **WHEN** a first Codex line started a turn in its chat, and no read follows
- **THEN** 5 minutes after that start, one more line SHALL be queued to that chat

#### Scenario: Two Codex lines with the same count

- **WHEN** the first line of a Codex chat was not seen starting, its retry's line is queued behind it with the same count, the first line then starts and the chat reads, and a new notice comes while the retry's line still waits
- **THEN** the hook SHALL take the first line's start for the first line's, because only the retry's line ends with `Again.`; the new notice SHALL be announced by the retry's line while that line waits, with no line of its own

#### Scenario: Two Codex lines with the same text

- **WHEN** a first Codex line A was queued at minute 0 and not seen starting, the chat read all at minute 1, a first line B with the same text was queued at minute 5:20, after A stopped waiting, A then starts at minute 5:30 and B at minute 5:40, and nobody reads after that
- **THEN** each start SHALL go to its own line, in queue order, and B's retry SHALL come 5 minutes after B's start, at minute 10:40, and not before

#### Scenario: A later line of ours starts first

- **WHEN** a Codex line of ours was not seen starting, and a line of ours queued after it is seen starting
- **THEN** the earlier line SHALL count as started at its queueing or the opening of its chat for it, so that its retry's time stays as it was, and a later start with its text SHALL go to the next line in queue order

#### Scenario: A lost Codex line keeps its retry

- **WHEN** a first Codex line went out, never starts, its chat was never opened, and the mailroom runs again only after the hour after which that line counts as lost, also after the clock was set back by a day
- **THEN** its retry SHALL be queued once in that round, while its notices are still eligible

#### Scenario: The line of a retry

- **WHEN** the line of a Codex retry waits in its chat and never starts
- **THEN** no further line SHALL be queued for those notices; a new notice SHALL be announced by that line while it waits, and get a line of its own once that line waited 5 minutes; once the retry's line counts as lost, an hour after it was queued or its chat was opened for it, its chat SHALL not be opened for it any more
