## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. After a tool call, the hook SHALL add the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, to the running turn as `additionalContext`, once, when a reminder is due in that chat: a notice that is unread and that no reminder showed there yet, also when its line still waits in the queue, or the chat's retry once it has come due, as message-delivery "A reminder for a chat in a turn comes at its next step" says. It SHALL show nothing when nothing is due, and SHALL carry no notice text. What the hook shows SHALL count as shown: for a notice whose line still waits, as that line's start would, so that the retry counts from the hook's hint; for a retry that came due, as the retry. A line of ours that starts when nothing is left to show SHALL be stopped by the prompt hook before the model runs, also when other mail is unread. The hook SHALL keep what it showed in the rows that the plugin keeps today for a wake and its retry, with ids and times only (AI).

The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing where the plugin is off, inside Orca and in the standalone Codex command line, as "Codex plugin in the Codex app" says, nothing in a chat with no name, and nothing when it cannot read the store within its time limit; those notices then wait for the queued line. The hook runs only once the user has trusted the plugin's hooks again in the Codex app after the update that brings it; until then the queued line works as before. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Codex chat holding `kq/home` is in a turn, its line waits in the queue, and a tool call ends after that
- **THEN** the hook SHALL add the fixed hint for `kq` to the running turn after that call, with no notice text, and the turn SHALL go on (not yet seen)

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

The waiter armed at Stop SHALL stay, for an idle chat and for the end of a turn. What the wake of a waiter that still waits from an earlier Stop does in a turn that the user started is not yet seen. A chat whose process the app stopped has neither hook nor waiter: it waits for the reopener, as "A stopped Claude Code home chat is reopened when the Mac is idle" says, or for the user. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Claude Code chat holding `kq/home` is in a turn, no waiter or prompt hook claimed it, and a tool call ends after that
- **THEN** the hook SHALL claim the notice for that chat and add the fixed hint for `kq` to the running turn after that call, and the turn SHALL go on (not yet seen)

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

When a notice for an Orca bot chat comes while that chat is in a turn, the Orca mailroom SHALL deliver it by a way of Orca's own that puts it into the running turn at the chat's next step, without stopping the turn: Orca mail that steers a busy chat, or `orca agent send` with `--now`. Which of the two does so, and how its text shows in the chat, is not yet seen; the way that was seen to do so SHALL be named here before it is built. It SHALL NOT use `--interrupt`, which stops the turn. A way SHALL NOT be used when Orca shows its text as the user's own message, when its target cannot be tied without doubt to the chat that the routing picks, when its receipt cannot be checked as surely as a mail's is today, or when the notice text would be on its command line. The text SHALL be the wrapped notice, as in any Orca mail, under 10,240 bytes in UTF-8, and SHALL reach Orca's command only as a file, as "Orca plugin is Orca's mailroom" says. The notices for one chat SHALL go by one way, one at a time, in the order that "One message at a time" gives, as today. An idle chat SHALL get the notice as Orca mail, as today, and everything else of "Orca plugin is Orca's mailroom" SHALL stay as it is.

#### Scenario: A bot chat in a turn

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is in a turn, or for `kq/review` while the chat it maps to is in a turn
- **THEN** the notice SHALL come into that turn at its next step, and the turn SHALL go on (not yet seen)

#### Scenario: An idle bot chat

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is idle
- **THEN** the notice SHALL come as Orca mail and start a turn there, as today (seen 2026-12-19)

#### Scenario: The text does not pose as the user

- **WHEN** a notice comes into a running turn of an Orca bot chat
- **THEN** its text SHALL start with Heyfleet's own first line and say who sent it, and Orca SHALL NOT show it as the user's own message
