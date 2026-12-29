## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. After a tool call, the hook SHALL add the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, to the running turn as `additionalContext`, once, when a reminder is due in that chat: a notice that is unread and that no reminder showed there yet, also when its line still waits in the queue, or the chat's retry once it has come due, as message-delivery "A reminder for a chat in a turn comes at its next step" says. It SHALL show nothing when nothing is due, and SHALL carry no notice text. What the hook shows SHALL count as shown: for a notice whose line still waits, as that line's start would, so that the retry counts from the hook's hint; for a retry that came due, as the retry. A line of ours that starts when nothing is left to show SHALL be stopped by the prompt hook before the model runs, also when other mail is unread. The hook SHALL keep what it showed in the rows that the plugin keeps today for a wake and its retry, with ids and times only (AI).

The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing where the plugin is off, inside Orca and in the standalone Codex command line, as "Codex plugin in the Codex app" says, nothing in a chat with no name, and nothing when it cannot read the store within its time limit; those notices then wait for the queued line. The hook runs only once the user has trusted the plugin's hooks again in the Codex app after the update that brings it; until then the queued line works as before. With a throwaway plugin on 2026-12-28 (ChatGPT app with bundled codex-cli 0.180.0-alpha.5.1), a probe text (not the fixed hint) came into the running turn after a tool call, as a developer message, before the next model call; with the plugin's test build on 2026-12-29, the hook added the fixed hint after a 30 s tool call (for a notice stored while the command ran), the model called `inbox` by itself in the same turn, and the prompt hook stopped the queued line before the model ran.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Codex chat holding `kq/home` is in a turn, its line waits in the queue, and a tool call ends after that
- **THEN** the hook SHALL add the fixed hint for `kq` to the running turn after that call, with no notice text, and the turn SHALL go on (seen with a throwaway plugin on 2026-12-28: a probe text, not the fixed hint, came into the running turn as a developer message after a tool call, before the next model call; seen with the plugin's test build on 2026-12-29: the hook added the fixed hint as a developer message after the 30 s tool call, the model called `inbox` by itself in that turn, and the prompt hook stopped the queued line before the model ran)

#### Scenario: The next tool call

- **WHEN** the hook showed a notice in a running turn, and the turn makes another tool call less than 5 minutes later, before the chat reads
- **THEN** the hook SHALL add nothing for that notice

#### Scenario: The retry in a running turn

- **WHEN** the hook showed a notice at minute 0, no read of that chat follows, and a tool call of the same turn ends at minute 6
- **THEN** the hook SHALL show the hint once more, as the chat's retry, and nothing more SHALL show that notice on its own account

#### Scenario: The line after a turn in which everything was shown

- **WHEN** the hook showed every unread notice of the chat in its running turn, and the line queued for them starts after the turn, less than 5 minutes later
- **THEN** the prompt hook SHALL stop that line before the model runs

#### Scenario: A chat with no name

- **WHEN** a tool call ends in a Codex chat that holds no name
- **THEN** the hook SHALL add nothing

### Requirement: A Claude Code chat in a turn gets its reminder after a tool call

The Claude Code plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Claude desktop app. When that chat holds a name and a notice for it is unread, stored locally and not yet claimed in that chat, the hook SHALL claim it for that chat and add the fixed hint to the running turn as `additionalContext`. It SHALL share that claim with the waiter and the prompt hook, as they share it today: a notice that one of them claimed first SHALL NOT be claimed or shown by the hook, so that each notice is announced once in that chat. The hint SHALL be the fixed hint of the prompt hook and the waiter, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the `claude` command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the waiter.

The waiter armed at Stop SHALL stay, for an idle chat and for the end of a turn. A waiter that still waits from an earlier Stop, in a turn that the user started, claimed a notice stored during a 30 s command about 1 s later; its wake did not stop the command, and Claude Code took it into the same turn when the command ended, before the next model call (`absorbed_mid_turn`), so a hook after that tool call found the notice already claimed and had nothing more to tell; a notice that came while the model wrote its last answer with no tool started a new turn 4 ms after the turn's Stop (seen 2026-12-29 with a throwaway plugin, Claude.app engine 2.1.358, Heyfleet 0.8.0). So the hook tells a notice where no waiter waits during the turn, for example in the first turn of a new chat, or for a second notice after the waiter fired. A chat whose process the app stopped has neither hook nor waiter: it waits for the reopener, as "A stopped Claude Code home chat is reopened when the Mac is idle" says, or for the user. A `PostToolUse` hook's `additionalContext` came in the next model request of the running turn, as a system block, after each of three tool calls (seen 2026-12-29 with the same throwaway plugin). The hook's own claim and hint were seen with the plugin's test build on 2026-12-29 (Claude.app 20.3155.2, engine 2.1.358): in the first turn of a new chat, with no waiter alive, the hook claimed a notice stored during a 30 s command and its hint came in the next model request after that command; in the next turn, the waiter from the turn before told a notice stored during the first of two commands, the hook after that command told nothing, and the hook after the second command told a notice stored during it; each notice was told once.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Claude Code chat holding `kq/home` is in a turn, no waiter or prompt hook claimed it, and a tool call ends after that
- **THEN** the hook SHALL claim the notice for that chat and add the fixed hint for `kq` to the running turn after that call, and the turn SHALL go on (a hook's text in the running turn seen 2026-12-29 with a throwaway plugin; the hook's own claim, with no waiter alive, seen 2026-12-29 with the plugin's test build)

#### Scenario: Told once

- **WHEN** the hook told a notice in a running turn, and the turn ends with that notice still unread
- **THEN** the waiter armed at that Stop SHALL NOT wake the chat for it, and the notice SHALL stay unread for `inbox`

#### Scenario: No tool call left

- **WHEN** a notice arrives while the chat writes its last answer, with no further tool call
- **THEN** no hook SHALL tell it in that turn, and the waiter armed at Stop SHALL wake the chat right after the turn

#### Scenario: A chat with no name

- **WHEN** a tool call ends in a Claude Code chat that holds no name
- **THEN** the hook SHALL add nothing and claim nothing

### Requirement: An Orca bot chat in a turn gets its notice at its next step

When a notice for an Orca bot chat comes while that chat is in a turn, the Orca mailroom SHALL deliver it by a way of Orca's own that puts it into the running turn at the chat's next step, without stopping the turn: Orca mail, as today. That is the way that was seen to do so (Orca 1.4.326 with Heyfleet 0.8.0, 2026-12-28, in a Claude bot chat): mail that came while a command ran came in when the command ended, before the next model call, and the same turn went on with it; mail that came while the model wrote its last answer and called no tool started a new turn right when that turn ended; Orca showed the mail as a mail, not as the user's own message; for Heyfleet's own mail it showed "." as the sender and the subject "Heyfleet notice", and the wrapped text named the sender. `orca agent send --now` is not used: in the same check it moved the running command to the background at once, Orca showed its text as the user's own message, and it takes its text only on its command line. It SHALL NOT use `--interrupt`, which stops the turn. A way SHALL NOT be used when Orca shows its text as the user's own message, when its target cannot be tied without doubt to the chat that the routing picks, when its receipt cannot be checked as surely as a mail's is today, or when the notice text would be on its command line. The text SHALL be the wrapped notice, as in any Orca mail, under 10,240 bytes in UTF-8, and SHALL reach Orca's command only as a file, as "Orca plugin is Orca's mailroom" says. The notices for one chat SHALL go by one way, one at a time, in the order that "One message at a time" gives, as today. An idle chat SHALL get the notice as Orca mail, as today, and everything else of "Orca plugin is Orca's mailroom" SHALL stay as it is.

#### Scenario: A bot chat in a turn

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is in a turn, or for `kq/review` while the chat it maps to is in a turn
- **THEN** the notice SHALL come into that turn at its next step, and the turn SHALL go on (seen 2026-12-28 on Orca 1.4.326 in a Claude bot chat, while a command ran: with Heyfleet 0.8.0's own mail in the Home Chat, and with an Orca test mail of fixed text in the Home Chat and in a named chat)

#### Scenario: An idle bot chat

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is idle
- **THEN** the notice SHALL come as Orca mail and start a turn there, as today (seen 2026-12-19)

#### Scenario: The text does not pose as the user

- **WHEN** a notice comes into a running turn of an Orca bot chat
- **THEN** its text SHALL start with Heyfleet's own first line and say who sent it, and Orca SHALL NOT show it as the user's own message (seen 2026-12-28 on Orca 1.4.326 with Heyfleet 0.8.0: a mail with the subject "Heyfleet notice")

## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. A notice not yet announced in a chat SHALL get a line in the next round, also when an earlier line of the plugin has started a turn there, and also when that chat has not called `inbox` since: no line SHALL wait for a read. While a line of the plugin still waits in that chat (queued, not yet seen starting, not lost, and less than 5 minutes past its queueing or the opening of its chat for it), no other line of the plugin SHALL be queued there: that line counts for every unread notice, because the turn it starts reads the whole inbox, so a notice that comes meanwhile SHALL be announced by it and owe its retry from it. The one retry that "A wake that nobody read is retried once" gives comes on top. A line SHALL be added at the end of the chat's queue, behind every line and message queued there before it; Codex starts it only once the chat is idle, so a line SHALL never stop a running turn or go ahead of an earlier one. So a chat can get more lines than its notices need: the turn of the first one reads the whole inbox, and the prompt hook stops each later line that finds nothing unread, before the model runs. A later line that still finds unread notices, for example after a partial read, starts a turn of its own, which costs one more turn of that chat's AI. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs; so SHALL a line of the plugin that starts when the hook after a tool call already showed every unread notice of that chat and no retry is due, also when that mail is still unread, as "A Codex chat in a turn gets its reminder after a tool call" says. The hook SHALL take the start of a line of the plugin for the start of the oldest line with exactly that text that has not started yet, since Codex starts queued messages in order; the start of one line SHALL change nothing for another line. A first queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A first queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. For the queue of a retry, "A wake that nobody read is retried once" says what follows its failure, its uncertain outcome or a takeover. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own and no retry, stay unread for that chat's `inbox`, and be counted by later hints.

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

### Requirement: Setup and doctor

A setup command (`heyfleet setup`) SHALL do the owner's one-time setup per machine and harness: check Node 26, gcloud and prerequisites, make the keys, create the two subscriptions on existing topics without creating topics, record the fallback, publish the card, and print the friend code. Setup SHALL write nothing until every check is done and none has found a problem. A 403 for a topic, an unclear look at the address, and another computer that uses an address which this identity already has are no problem here: setup says them and goes on (see identity-and-friends). A `doctor` command (`heyfleet doctor`) SHALL report in plain words what is missing or wrong, failing and exiting 1 when a subscription is missing (for example deleted) or has the wrong filter, while an inactive mailroom alone SHALL pass. For Codex, `doctor` SHALL report `trusted (3 hooks)` when all three hooks, `PreToolUse`, `UserPromptSubmit` and `PostToolUse`, are enabled and trusted, SHALL fail when a readable non-empty hook selection misses any of them or has a disabled or untrusted hook, and SHALL report `not known` without failing when the hook selection is empty, unreadable, timed out, or the bundled Codex app binary is unavailable. A `rotate` command (`heyfleet rotate --harness <h>`) SHALL check the saved Google Cloud project ID with setup's standard project ID rule before making new keys, replace an identity's keys while keeping its identity id and inbox, queue a `rotate` message (below also called rotate notice) for each current friend, and publish the new card; it is owner-only like setup, with no agent tool. Each of these commands SHALL exit 0 when all is well, 1 on a problem, and 2 when it was called wrongly. After keys are rotated and rotate notices are queued, `rotate` SHALL report what really happened across three outcomes decided by whether the new card is confirmed published and whether any rotate notice is still pending: if it is not confirmed that the new card is published (for example if publishing failed, timed out, lost the lease before commit, or `config.json` changed or was damaged), it SHALL fail (exit 1), report `card: 'pending'`, state that keys rotated and notices are queued and that it is not confirmed that the new card is published (with the reason), say what comes next (let the mailroom publish it or run setup), and never tell the owner to run `rotate` again; if the new card is published (by `rotate` or the running mailroom) and one or more rotate notices are still pending, it SHALL succeed (exit 0) with `card: 'published'` (or `'mailroom'`), exact queued/published/pending counts, and one note stating how many rotate notices are not sent yet, the reason when there is one, not to run `rotate` again, and what comes next (the mailroom sends them later, or after restarting the app on a config change or repairing `config.json` / running setup when damaged); if the card is published and no rotate notice is pending, it SHALL succeed (exit 0) with no note even if an error occurred after the last notice went out.

#### Scenario: Doctor on a healthy machine

- **WHEN** the owner runs `doctor` after setup on a healthy machine (whether the mailroom is currently running or not)
- **THEN** it SHALL report the identity, the friend code, the two subscriptions, the fallback, the mailroom status (`running` or `not running`) and "ok", and exit 0

#### Scenario: Doctor flags missing or wrong subscription

- **WHEN** a subscription is gone, or has the wrong filter or topic, and the owner runs `doctor`
- **THEN** `doctor` SHALL report the subscription problem in plain words and exit 1

#### Scenario: Antigravity, Orca and Copilot record and check node-path and gcloud-dir

- **WHEN** `heyfleet setup` runs for Antigravity, Orca or GitHub Copilot, and `heyfleet doctor` checks that harness
- **THEN** setup SHALL require Node 26 or newer on `PATH` and record absolute `node-path` and `gcloud-dir` files, and `doctor` SHALL fail (exit 1) if either file is missing, relative, or does not point to Node 26 or newer or an executable `gcloud`

#### Scenario: Setup and rotate wait up to 60 seconds for a running mailroom

- **WHEN** `heyfleet setup` or `heyfleet rotate` needs the card published while another process holds the mailroom lease
- **THEN** it SHALL wait up to 60 seconds without taking the lease for the running mailroom to publish the card or release the lease, and if the card is still not published and the lease is still held after 60 seconds it SHALL fail (exit 1) as incomplete (with `rotate` telling the owner not to run `rotate` again)

#### Scenario: Codex hooks not trusted

- **WHEN** the owner runs `heyfleet doctor --harness codex` and the bundled Codex app returns a readable non-empty heyfleet hook selection missing any of the three hooks or containing a disabled or untrusted hook
- **THEN** `doctor` SHALL fail the `hooks` check, tell the owner to switch on and trust all three hooks in Settings > Hooks in the Codex app, and exit 1

#### Scenario: Codex hooks not known

- **WHEN** the owner runs `heyfleet doctor --harness codex` and the hook query returns zero matching hooks, times out, cannot be read, or the bundled Codex binary is unavailable
- **THEN** `doctor` SHALL report `not known` for `hooks` and SHALL NOT fail the check on that account

#### Scenario: Rotate refuses an invalid project ID before making new keys

- **WHEN** `config.json` holds a project ID that fails setup's standard project ID check and the owner runs `heyfleet rotate --harness <h>`
- **THEN** `rotate` SHALL fail in Phase 1 (exit 1), write nothing, keep the existing keys unchanged, and report the invalid project ID

#### Scenario: Rotate reports what happened by card confirmation and pending notices

- **WHEN** `heyfleet rotate --harness <h>` finishes Phase 3 after rotating keys and queueing rotate notices
- **THEN** if the card publish is not confirmed (error, timeout, lease lost before commit, or changed/damaged config), `rotate` SHALL exit 1 with `card: 'pending'` and state that it is not confirmed that the new card is published (with the reason) without saying to rotate again; if the card is published (`'published'` or `'mailroom'`) and one or more rotate notices remain pending (from a deferred publish such as HTTP 503/offline, a topic change, a drain error, or a running mailroom), `rotate` SHALL exit 0 with exact queued/published/pending counts and one note naming the pending count, the reason when there is one, not to rotate again, and any prerequisite (restarting the app on a config change or repairing `config.json` / running setup when damaged) before the mailroom sends them; and if the card is published and zero rotate notices are pending, `rotate` SHALL exit 0 with no note even if an error occurred after the last notice went out
