## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. A notice SHALL count as shown in a chat once it was shown to that chat's AI: by the prompt hint, by a line of ours that started a turn there, by this hook, or by a retry. A line of ours that started SHALL count as having shown every notice that was unread and routed to that chat when it started, whichever of our lines it was. A line that waits in the queue has shown nothing. For each chat the plugin SHALL keep a record of the notices shown there, with how and when, apart from the record of a retry and from the claims of a wake. It SHALL hold only ids, kinds and times, and no notice text; the entry of a notice SHALL go when that notice is read or deleted, and after 7 days at the latest.

When the chat holds a name, and a notice that the routing picks for it is unread, still eligible as for any announcement, stored locally and not yet shown there, the hook SHALL add the fixed hint to the running turn as `additionalContext`, and SHALL record, in the same transaction, that it showed those notices. The hint SHALL be the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL NOT show a notice whose wake had an uncertain outcome or met a takeover: such a notice gets no hint of its own, as "Codex plugin in the Codex app" says.

The first time a notice is shown in a chat SHALL be its first reminder there, also when it is the hook's tell. A retry, 5 minutes after that first reminder when no read followed, SHALL be its second. Nothing more SHALL show it on its own account. So each notice SHALL be shown at most twice in a chat on its own account; the reminder of a later notice MAY count it in its number. The mailroom SHALL queue no line other than a retry's line for a chat whose unread notices were all shown there already. A line of ours that is not a retry's line, and that starts when the chat has no unread notice that was not yet shown there, SHALL be stopped by the prompt hook before the model runs, as a line that finds nothing unread is today. The line of a retry SHALL be stopped only when nothing is unread.

The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing where the plugin is off: inside Orca, and in the standalone Codex command line where Codex lets the plugin tell the difference, with the known limits that "Codex plugin in the Codex app" names. It SHALL add nothing in a chat with no name, and nothing when it cannot read the store within its time limit; those notices then wait for the queued line. The hook runs only once the user has trusted the plugin's hooks again in the Codex app after the update that brings it; until then the queued line works as before. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Codex chat holding `kq/home` is in a turn, its line waits in the queue, and a tool call ends after that
- **THEN** the hook SHALL add the fixed hint for `kq` to the running turn after that call, with no notice text, and the turn SHALL go on (not yet seen)

#### Scenario: The next tool call

- **WHEN** the hook showed a notice in a running turn, and the turn makes another tool call before the chat reads it
- **THEN** the hook SHALL add nothing for that notice

#### Scenario: The hook comes before the queue

- **WHEN** a notice is stored, and a tool call of the running turn ends before the mailroom queued a line for it
- **THEN** the hook SHALL show the notice, and the mailroom SHALL queue no line for it

#### Scenario: The line after a turn in which everything was shown

- **WHEN** the hook showed every unread notice of the chat in its running turn, and the chat read them all, some of them or none, and the line queued for them starts after the turn
- **THEN** the prompt hook SHALL stop that line before the model runs

#### Scenario: No read after the tell

- **WHEN** the hook showed a notice in a running turn, and no read of that chat follows
- **THEN** its retry SHALL come 5 minutes after that tell, and nothing more SHALL show it on its own account afterwards

#### Scenario: A partial read

- **WHEN** a line of ours started and showed notices A and B, the chat reads only A, and notice C is stored during that turn
- **THEN** after the next tool call the hook SHALL show C, and SHALL show nothing for B

#### Scenario: Two lines with the same count

- **WHEN** a line of ours for notice A, with the count 1, waits; A expires; notice B gets its own line with the count 1; and A's old line then starts
- **THEN** B SHALL count as shown by that start, and B's own line SHALL be stopped when it starts

#### Scenario: The start of a retry's line

- **WHEN** the line of a retry starts while one of its notices is still unread
- **THEN** the prompt hook SHALL let it run, and the hook SHALL show none of those notices again in that turn

#### Scenario: The name moves to another chat

- **WHEN** notices were shown in a chat, and another chat then takes that chat's name
- **THEN** those notices SHALL count as not yet shown in the new chat, which SHALL get its own first reminder

#### Scenario: An uncertain queue or a takeover

- **WHEN** `codex queue` for a notice timed out, was stopped, or the lease was taken over before or while it ran, and a tool call of the running turn then ends
- **THEN** the hook SHALL NOT show that notice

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

The Claude Code plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Claude desktop app. When that chat holds a name, and a notice that the routing picks for it is unread, still eligible as for any announcement, stored locally, and not yet claimed in that chat, the hook SHALL claim it for that chat and add the fixed hint to the running turn as `additionalContext`. It SHALL share that claim with the waiter and the prompt hook: a notice that one of them claimed first SHALL NOT be claimed or shown by the hook, so that each notice is announced once in that chat, as message-delivery says. The hint SHALL be the fixed hint of the prompt hook and the waiter, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the `claude` command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the waiter.

The waiter armed at Stop SHALL stay, for an idle chat and for the end of a turn. A waiter that still waits from an earlier Stop while a turn of the user runs SHALL NOT keep a notice from the chat's next step: when its wake reaches a running turn only after that turn, it SHALL leave a chat in a turn to the hook. What that wake does in a running turn is not yet seen. Whatever way is chosen for it, a notice that comes while the chat is idle after the user stopped a turn SHALL still wake it without another prompt, also when the waiter from before that turn still lives. A chat whose process the app stopped has neither hook nor waiter: it waits for the reopener, as "A stopped Claude Code home chat is reopened when the Mac is idle" says, or for the user. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Claude Code chat holding `kq/home` is in a turn, no waiter or prompt hook claimed it, and a tool call ends after that
- **THEN** the hook SHALL claim the notice for that chat and add the fixed hint for `kq` to the running turn after that call, and the turn SHALL go on (not yet seen)

#### Scenario: Told once

- **WHEN** the hook told a notice in a running turn, and the turn ends with that notice still unread
- **THEN** the waiter armed at that Stop SHALL NOT wake the chat for it, and the notice SHALL stay unread for `inbox`, as after any announcement

#### Scenario: No tool call left

- **WHEN** a notice arrives while the chat writes its last answer, with no further tool call
- **THEN** no hook SHALL tell it in that turn, and the waiter armed at Stop SHALL wake the chat right after the turn

#### Scenario: A waiter from an earlier turn

- **WHEN** a waiter from an earlier Stop still waits, the user starts a turn, a notice arrives, and a tool call of that turn ends after it
- **THEN** the chat SHALL get the reminder once, at the next step after that tool call, by the waiter's wake or by the hook (not yet seen)

#### Scenario: A notice after the user stopped a turn

- **WHEN** the user stopped a turn of the chat, the chat is idle, and a notice comes for it
- **THEN** the chat SHALL be woken without another prompt, also when the waiter from before that turn still lives

#### Scenario: A chat with no name

- **WHEN** a tool call ends in a Claude Code chat that holds no name
- **THEN** the hook SHALL add nothing and claim nothing

### Requirement: An Orca bot chat in a turn gets its notice at its next step

When a notice for an Orca bot chat comes while that chat is in a turn, the Orca mailroom SHALL deliver it by a way of Orca's own that puts it into the running turn at the chat's next step, without stopping the turn: Orca mail that steers a busy chat, or `orca agent send` with `--now`. Which of the two does so, and how its text shows in the chat, is not yet seen; the way that was seen to do so SHALL be named here before it is built. It SHALL NOT use `--interrupt`, which stops the turn. A way SHALL NOT be used when Orca shows its text as the user's own message, when its target cannot be tied without doubt to the chat that the routing picks (the bot's Home Chat, or the Orca chat that a named chat maps to), when its receipt cannot be checked as surely as a mail's is today (exit 0, `ok: true` and a message id), or when the notice text would be on its command line. The text SHALL be the wrapped notice, as in any Orca mail: under Heyfleet's own first line it says who sent it, another agent or Heyfleet itself. It SHALL stay under 10,240 bytes in UTF-8, as an answer of `inbox` does, and SHALL reach Orca's command only as a file, as "Orca plugin is Orca's mailroom" says. All notices for one chat SHALL be sent by one way, one at a time, in the order that "One message at a time" gives, each only after Orca took the one before, also across the end of a turn. An idle chat SHALL get the notice as Orca mail, as today. The notice SHALL count as read once Orca took it, and a refusal, a result that cannot be read and a stop SHALL count as that requirement and "A stopping Orca mailroom ends its delivery" say.

#### Scenario: A bot chat in a turn

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is in a turn, or for `kq/review` while the chat it maps to is in a turn
- **THEN** the notice SHALL come into that turn at its next step, and the turn SHALL go on (not yet seen)

#### Scenario: An idle bot chat

- **WHEN** a notice for the Orca bot `kq` arrives while its Home Chat is idle
- **THEN** the notice SHALL come as Orca mail and start a turn there, as today (seen 2026-12-19)

#### Scenario: The text does not pose as the user

- **WHEN** a notice comes into a running turn of an Orca bot chat
- **THEN** its text SHALL start with Heyfleet's own first line and say who sent it, another agent with its address or Heyfleet itself, and Orca SHALL NOT show it as the user's own message

#### Scenario: Two notices across the end of a turn

- **WHEN** notice A is sent to a bot chat near the end of its turn, and notice B comes for it right after
- **THEN** B SHALL be sent by the same way as A, and only after Orca took A; how Orca then shows the two is not yet seen

#### Scenario: The longest notice

- **WHEN** a notice of the longest text, with the longest addresses, comes into a running turn of an Orca bot chat
- **THEN** the text that Orca gets SHALL be under 10,240 bytes in UTF-8

## MODIFIED Requirements

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the mailroom SHALL try to bring the wake into the running turn at its next step, as an urgent message of the user can, so that it starts no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. When that move is not confirmed, the mailroom SHALL keep, for that chat, the id of that item and the exact line, and nothing else. After a later move in that chat that the app's answer confirms, the mailroom SHALL remove from that queue, each named by its id, every item whose id it kept for that chat and whose text is still exactly the line it kept: an older line of ours, which the line just moved makes needless, because that line counts every unread notice and `inbox` gives them all. It SHALL move first and remove after. It SHALL remove no other item: an item that it did not find right after its own send, one whose text was changed, and an exact copy of a line of ours that the user queued SHALL stay. When the app's answer does not confirm the move, it SHALL remove nothing. A kept id SHALL go once its item is removed or no longer in the queue, and after 24 hours at the latest. It SHALL move or remove nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing in the app's queue: the wake SHALL count as sent, nothing more SHALL be moved or removed, and a line of ours that is still queued starts a turn once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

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

- **WHEN** a Copilot chat in a turn has in its queue an older line of ours, whose id the mailroom kept when its move was not confirmed, and a message of the user, and a new notice's line is sent and its move is confirmed
- **THEN** after that move the older line SHALL be removed by its id, no turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: The user's copy of our line

- **WHEN** the user queued, word for word, the text of a line of ours, and a new line of ours is moved into the running turn
- **THEN** the user's item SHALL stay in the queue

#### Scenario: An item that the user changed

- **WHEN** the mailroom kept the id of an older line of ours, the user changed that item's text, and a new line of ours is moved into the running turn
- **THEN** that item SHALL stay in the queue

#### Scenario: A newer item

- **WHEN** an item with the text of a line of ours came into the queue after the line that was just moved, and its id was not kept
- **THEN** that item SHALL stay in the queue

#### Scenario: A move that is not confirmed

- **WHEN** `github session queue send-now` exits 0, but its answer does not confirm that the line was moved into the running turn
- **THEN** nothing SHALL be removed, and the id of that line SHALL be kept

#### Scenario: A removal fails

- **WHEN** the move was confirmed, and removing an older line of ours fails, gives an answer that cannot be read, or does not answer in time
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
