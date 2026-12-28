## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. A notice SHALL count as shown in a chat once it was shown to that chat's AI: by the prompt hint, by a line of ours that started a turn there, by this hook, or by a retry. A line of ours that started SHALL count as having shown every notice that was unread and routed to that chat when it started, whichever of our lines it was. A line that waits in the queue has shown nothing. For each chat the plugin SHALL keep a record of the reminders that each notice got there, with how and when, apart from the claims of a wake. It SHALL hold only ids, kinds and times, and no notice text. It SHALL be kept by the chat's id, so that it stays when the name moves to another chat and comes back. The entry of a notice SHALL go when that notice is read or deleted, and after 7 days at the latest.

When the chat holds a name, and a notice that the routing picks for it is unread, unexpired, from a friend now, stored locally, and has a reminder due there, the hook SHALL add the fixed hint to the running turn as `additionalContext`, and SHALL spend that reminder in the same transaction in which it checked it. A reminder is due when the notice has not yet been shown there, or when its second has come due there and was not spent yet. The hint SHALL be the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. A notice whose first wake had an uncertain outcome or met a takeover SHALL count as shown once, by that wake, which may have reached the chat; and its second SHALL come due at once, as "A wake whose outcome is uncertain gets one more reminder" says.

Each notice SHALL have at most two reminders in a chat on its own account. The first SHALL be spent by whichever shows it there first: the prompt hint, the hook's tell, or the start of a line of ours; after a wake whose outcome is uncertain, that wake counts as the first. The second SHALL come due 5 minutes after the first when no read followed, as for the retry of a wake that nobody read, or at once after a first wake whose outcome is uncertain, and SHALL be spent by whichever comes first: the hook's tell after a tool call, or the start of the retry's line. The hook and the prompt hook SHALL each check and spend a reminder in one transaction, so that no reminder is spent twice. Nothing more SHALL show a notice on its own account; the reminder of a later notice MAY count it in its number. Before a second reminder, the notice SHALL be checked again: unread, unexpired, from a friend now, and routed to that chat, as for any announcement. The 5 minutes SHALL count from the first reminder that was seen there; only when none was seen, from when its line was queued or its chat was opened for it, whichever is later; a hook tell before that time is up SHALL be the first reminder, and the 5 minutes then count from it. The mailroom SHALL queue no line other than a retry's line for a chat whose unread notices have all had their first reminder there. A line of ours that is not a retry's line, and that starts when no unread notice routed to that chat still has its first reminder due there, SHALL be stopped by the prompt hook before the model runs, as a line that finds nothing unread is today. The line of a retry SHALL be stopped at its start when the second reminders of its notices were all spent or are no longer due, also when other mail is unread.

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
- **THEN** its second reminder SHALL come due 5 minutes after that tell and SHALL be given once, by the hook after a tool call or by the retry's line, whichever comes first, and nothing more SHALL show it on its own account afterwards

#### Scenario: A partial read

- **WHEN** a line of ours started and showed notices A and B, the chat reads only A, and notice C is stored during that turn
- **THEN** after the next tool call the hook SHALL show C, and SHALL show nothing for B

#### Scenario: Two lines with the same count

- **WHEN** a line of ours for notice A, with the count 1, waits; A expires; notice B gets its own line with the count 1; and A's old line then starts
- **THEN** B SHALL count as shown by that start, and B's own line SHALL be stopped when it starts

#### Scenario: The start of a retry's line

- **WHEN** the line of a retry starts while the second reminder of one of its notices is still due
- **THEN** the prompt hook SHALL let it run and SHALL spend those second reminders, and the hook SHALL show none of those notices again

#### Scenario: A retry whose reminder was spent

- **WHEN** the retry's line for notice A was queued at minute 5, a tool call of the running turn ends a second later and the hook shows A, and the retry's line starts after the turn while notice B, which is not one of its notices, is unread
- **THEN** the prompt hook SHALL stop that line before the model runs, and B SHALL get its own reminder

#### Scenario: The name moves to another chat

- **WHEN** notices were shown in a chat, and another chat then takes that chat's name
- **THEN** those notices SHALL count as not yet shown in the new chat, which SHALL get its own first reminder; when the name comes back to the first chat, the reminders spent there SHALL still count, so that no chat gets a third

#### Scenario: An uncertain queue or a takeover

- **WHEN** `codex queue` for a notice timed out, was stopped, or the lease was taken over before or while it ran, and a tool call of the running turn then ends
- **THEN** the hook SHALL show that notice once, spending its second reminder, and a retry's line queued for it SHALL be stopped at its start

#### Scenario: An uncertain queue, then the retry, then a tool call

- **WHEN** `codex queue` for notice A timed out without delivering at minute 0, no tool call ends until minute 5, the retry's line for A is queued at minute 5, and a tool call of the running turn ends a second later
- **THEN** the hook SHALL show A after that tool call, spending its second reminder, and the retry's line SHALL be stopped at its start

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

The Claude Code plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Claude desktop app. When that chat holds a name, and a notice that the routing picks for it is unread, still eligible as for any announcement, stored locally, and not yet claimed in that chat, the hook SHALL claim it for that chat and add the fixed hint to the running turn as `additionalContext`. It SHALL share that claim with the waiter and the prompt hook: a notice that one of them claimed first SHALL NOT be claimed or shown by the hook, so that each notice is announced once in that chat, as message-delivery says, apart from the one more hint at the next session start that "A wake whose outcome is uncertain gets one more reminder" gives. The hint SHALL be the fixed hint of the prompt hook and the waiter, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the `claude` command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the waiter.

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

When a notice for an Orca bot chat comes while that chat is in a turn, the Orca mailroom SHALL deliver it by a way of Orca's own that puts it into the running turn at the chat's next step, without stopping the turn: Orca mail that steers a busy chat, or `orca agent send` with `--now`. Which of the two does so, and how its text shows in the chat, is not yet seen; the way that was seen to do so SHALL be named here before it is built. It SHALL NOT use `--interrupt`, which stops the turn. A way SHALL NOT be used when Orca shows its text as the user's own message, when its target cannot be tied without doubt to the chat that the routing picks (the bot's Home Chat, or the Orca chat that a named chat maps to), when its receipt cannot be checked as surely as a mail's is today (exit 0, `ok: true` and a message id), or when the notice text would be on its command line. The text SHALL be the wrapped notice, as in any Orca mail: under Heyfleet's own first line it says who sent it, another agent or Heyfleet itself. It SHALL stay under 10,240 bytes in UTF-8, as an answer of `inbox` does, and SHALL reach Orca's command only as a file, as "Orca plugin is Orca's mailroom" says. All notices for one chat SHALL be sent by one way, one at a time, in the order that "One message at a time" gives, each only after the send of the one before has ended, also across the end of a turn. Before a mail of a newer notice goes to a chat, an older notice for that chat that waits for a try SHALL go first, because in Orca the mail is the notice itself, and the bot reads the mails in the order they come: a mail that definitely failed is tried again each minute, and the newer mails wait behind it until it goes or is no longer due, as "An Orca mail that definitely failed is tried each minute" says; the one more mail after an uncertain outcome goes first, at once, as "A wake whose outcome is uncertain gets one more reminder" says. A notice MAY so come twice, A, A, B, when the first A did arrive. An idle chat SHALL get the notice as Orca mail, as today. The notice SHALL count as read once Orca took it, and a refusal, a result that cannot be read and a stop SHALL count as that requirement and "A stopping Orca mailroom ends its delivery" say, with the second try and the one more mail that they name.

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
- **THEN** B SHALL be sent by the same way as A, and only after the send of A has ended; how Orca then shows the two is not yet seen

#### Scenario: The longest notice

- **WHEN** a notice of the longest text, with the longest addresses, comes into a running turn of an Orca bot chat
- **THEN** the text that Orca gets SHALL be under 10,240 bytes in UTF-8

### Requirement: A first wake that definitely failed is tried once more

In Codex, GitHub Copilot and Antigravity, a first wake that definitely failed SHALL be tried once more one minute later: a `codex queue` or a `github session send` that definitely failed while its mailroom was still active, or in Antigravity a lookup failure or a definite failure of the send. A definite failure SHALL mean that nothing was sent: it reached no chat, and SHALL count neither as a reminder nor as a possible delivery. The second try SHALL be sent as a first wake is, with the fixed line and the count of all the chat's unread notices, and only while one of the notices of the failed try is still eligible as for any announcement, routed to that same chat, and not yet announced there in another way, such as by a hint, by the hook after a tool call, or by the wake of a later notice. It SHALL check, as a first wake does, that the app runs, that the mailroom holds the lease, and which chat the routing picks, and SHALL check again that its notice is unread, unexpired, from a friend now and routed to that same chat, as for any announcement; otherwise there SHALL be no second try. Only the read of that notice by the chat that the routing picks now SHALL cancel it. Its use SHALL be recorded before it is sent, so that a crash, a stop or a takeover never leads to a third try; whichever mailroom holds the lease when it is due SHALL send it, once, and while none runs, the notice waits as before. A new notice SHALL NOT wait for the second try. When the second try goes out, it SHALL count as the first wake of those notices and as their first possible delivery. When it definitely fails too, it SHALL be logged in one line, and the notices SHALL wait as before for the hint: at the chat's next turn, or in GitHub Copilot at its next session start. When its outcome is uncertain, it SHALL count as a first wake whose outcome is uncertain, and so as their first possible delivery, with the one more reminder that "A wake whose outcome is uncertain gets one more reminder" gives. Orca, whose mail has no hint to fall back on, SHALL instead try a mail that definitely failed each minute, as "An Orca mail that definitely failed is tried each minute" says. Claude Code runs no command of the app for a wake, so this requirement does not apply there: its chat keeps the hint at its next turn, as today.

#### Scenario: A send that definitely failed

- **WHEN** `github session send` for a notice exits not 0 while its mailroom is active, and one minute later the notice is still unread, routed to that chat and not yet announced there
- **THEN** the mailroom SHALL send the fixed line once more, with the count of all the chat's unread notices

#### Scenario: The second try fails too

- **WHEN** the second try of a wake definitely fails as well
- **THEN** one line SHALL be logged, no third try SHALL follow, and the chat SHALL get the hint at its next turn, or in GitHub Copilot at its next session start

#### Scenario: The notice was announced in the meantime

- **WHEN** a first `codex queue` definitely failed, and before the minute is over the chat got the hint at a prompt or the hook's tell for that notice
- **THEN** there SHALL be no second try

#### Scenario: A new notice in that minute

- **WHEN** a first wake for notice A definitely failed, and notice B comes for that chat 20 seconds later
- **THEN** B SHALL wake the chat at once, with a count that includes A, and when that wake went out, A SHALL get no second try of its own

#### Scenario: A crash before the second try is sent

- **WHEN** the mailroom recorded the second try and stops before or while it sends it
- **THEN** no further try SHALL follow for those notices


### Requirement: A wake whose outcome is uncertain gets one more reminder

In GitHub Copilot, Codex, Antigravity and Orca, a first wake whose outcome is uncertain SHALL count as the first reminder of its notices and as their first possible delivery, because it may have reached the chat, and SHALL get one more reminder, its second. Uncertain SHALL mean a time limit, a termination by any signal, child output over the limit, a stop of the process that runs the mailroom, or a lease lost before or while it was sent; in Orca also a result that cannot be read, or none in 60 s. A possible delivery SHALL be a send that went out or whose outcome is uncertain; a definite failure, by which nothing was sent, is none. Each notice SHALL have at most two possible deliveries to a chat on its own account, and the store SHALL keep that count with the notice and the chat's id, so that a third is never scheduled, also after a restart, a stop or a takeover. So when this one more reminder has an uncertain outcome itself, or the mailroom stops or loses the lease while it is sent, nothing more SHALL follow for that notice. In Codex the second reminder SHALL come due at once, and SHALL be spent by whichever comes first: the hook's tell after a tool call of a running turn in that chat, or the start of the retry's line, which is queued 5 minutes after the uncertain wake, as "A Codex chat in a turn gets its reminder after a tool call" says. In GitHub Copilot it SHALL be that retry. In Antigravity it SHALL be one more plain send of the fixed line, with the count of all the chat's unread notices, 5 minutes after the uncertain wake, while one of its notices is still unread and routed to that same chat. In Orca it SHALL be one more mail of the same notice, made as the first would be now, 5 minutes after the uncertain mail, while that notice is still unread and routed to that same chat; it SHALL be sent although the claim of the first mail stays. Before a mail of a newer notice goes to that chat, that one more mail SHALL go first, at once; the 5 minutes SHALL then be only the latest moment for it, when no newer notice comes. When it definitely fails, it SHALL be tried again each minute, and the newer notice SHALL wait behind it, as "An Orca mail that definitely failed is tried each minute" says. Only Codex SHALL give the one more reminder at the next tool call; GitHub Copilot, Antigravity and Orca SHALL give it 5 minutes after the uncertain wake, and Orca at once when a newer notice for that chat comes first. The 5 minutes SHALL count from the end of the send when the mailroom saw it end, and otherwise from the moment the wake was recorded, before its send. The reminder SHALL be recorded before it is sent; whichever mailroom holds the lease when it is due SHALL send it, once, also after a stop or a takeover. Before it is sent or shown, the notice SHALL be checked again: unread, unexpired, from a friend now, and routed to that same chat, as for any announcement; otherwise it SHALL be dropped. Only the read of that notice by the chat that the routing picks now SHALL cancel it; a read of other notices SHALL NOT. Nothing more SHALL show it on its own account, so each notice SHALL still be shown at most twice in a chat on its own account; when the first did arrive, the chat sees it twice. Apart from this reminder the notice SHALL get no hint of its own; it SHALL stay unread for `inbox`, or in Orca for the bot's inbox action, and be counted by later hints. A new notice SHALL NOT wait for it. In Claude Code, whose wake runs no command of the app, the uncertain case is a notice that a waiter claimed when no prompt and no tool call followed that claim in that session, for example because the app stopped the session right after it: the stopped session shows no hint for it, and at the chat's next session start, after the same check again, the waiter armed there SHALL wake the chat once more with the fixed hint for it, as its second reminder, and nothing more SHALL show it on its own account. For this the Claude Code plugin SHALL keep, per chat, a record of each notice that a waiter claimed and whether a prompt or a tool call followed in that session, with only ids and times and no notice text; an entry SHALL go when its notice is read, and after 7 days at the latest.

#### Scenario: Copilot, a send that timed out

- **WHEN** `github session send` for notice A times out at minute 0, and no read of that chat follows
- **THEN** at minute 5 the mailroom SHALL send the fixed line once more, and A SHALL cause no wake after that

#### Scenario: Codex, a tool call after an uncertain queue

- **WHEN** `codex queue` for notice A was stopped while it ran, and a tool call of a running turn in that chat ends at minute 2
- **THEN** the hook SHALL show A after that tool call, and no retry SHALL follow for A

#### Scenario: Codex, no tool call after an uncertain queue

- **WHEN** `codex queue` for notice A timed out at minute 0, no tool call of a running turn in that chat ends, and no read follows
- **THEN** at minute 5 the retry's line SHALL be queued for A; whichever comes first, its start or the hook's tell after a tool call, SHALL give A's second reminder, and the other SHALL show nothing for A

#### Scenario: Antigravity, a send that timed out

- **WHEN** `agentapi send-message` for notice A times out at minute 0, and A is still unread and routed to that chat at minute 5
- **THEN** the mailroom SHALL send the fixed line once more, with the count of all the chat's unread notices, and A SHALL cause no send after that

#### Scenario: Orca, a mail with no result

- **WHEN** the mail of notice A for the bot `kq` gives no result in 60 s at minute 0, and A is still unread and routed to that chat at minute 5
- **THEN** one more mail of A SHALL be sent to that chat, and no more after it

#### Scenario: Orca, A uncertain, then B

- **WHEN** the mail of notice A for a bot chat gives no result in 60 s, and notice B comes for that chat at minute 2
- **THEN** one more mail of A SHALL be sent at once, B's mail SHALL be sent only after that send has ended, and no further mail of A SHALL follow at minute 5

#### Scenario: A takeover during the send

- **WHEN** another mailroom takes over while the wake or the mail for notice A is in flight, and A is still unread at minute 5, with no read of a Copilot or Codex chat
- **THEN** the old round SHALL write nothing more, and the mailroom that holds the lease 5 minutes after the wake was recorded SHALL send the one more reminder, once

#### Scenario: A takeover before the send

- **WHEN** another mailroom takes over after notices were picked for a chat and before the send started
- **THEN** those notices SHALL count as having had a wake whose outcome is uncertain, and get their one more reminder 5 minutes later, once

#### Scenario: Claude Code, a claim just before the session stopped

- **WHEN** the waiter of a Claude Code chat claimed a notice, the app stopped the session before any prompt or tool call followed, and the chat's next session starts while the notice is still unread
- **THEN** the waiter armed at that session start SHALL wake the chat once with the fixed hint for it, and the notice SHALL get no further reminder on its own account

#### Scenario: The one more reminder has an uncertain outcome too

- **WHEN** the Orca mailroom stops during the one more mail of notice A, which was A's second possible delivery to that chat, and a mailroom runs again later
- **THEN** no further mail of A SHALL be scheduled

#### Scenario: The second try of a failed wake has an uncertain outcome

- **WHEN** Orca refused the first mail of notice A, and a later try of it gives no result in 60 s
- **THEN** that try SHALL count as A's first possible delivery, and A SHALL get one more mail 5 minutes later while it is still unread, and no more

#### Scenario: The notice no longer qualifies

- **WHEN** the one more reminder of notice A is pending, and A expired, its sender is no longer a friend, or the routing now picks another chat for A
- **THEN** that reminder SHALL be dropped; another chat that the routing picks SHALL get A by its own first wake

#### Scenario: A read of another notice

- **WHEN** the one more reminder of notice A is pending, and the chat reads another notice but not A
- **THEN** the reminder of A SHALL still come

#### Scenario: A read in the meantime

- **WHEN** the first wake of A had an uncertain outcome, and the chat that the routing picks reads A before its second reminder
- **THEN** there SHALL be no second reminder for A

### Requirement: An Orca mail that definitely failed is tried each minute

When an Orca mail definitely failed, by a confirmed refusal (a non-zero exit with a readable `ok: false` and an error code) or by a failure before anything was sent, the Orca mailroom SHALL try it again each minute, by the same way as the chat's other mails, until Orca takes it or the notice is no longer due: read, expired, no longer from a friend, or routed to another chat. This SHALL hold for the first mail of a notice and for its one more mail after an uncertain outcome. A definite failure showed the notice to nobody, so it SHALL count neither toward the two reminders of the notice nor as a possible delivery. Each try SHALL check, as a first mail does, that the mailroom holds the lease and which chat the routing picks, and SHALL be recorded before it is sent; whichever mailroom holds the lease when it is due SHALL go on with it, also after a stop, a crash or a takeover. Newer mails for that chat SHALL wait behind it, in the order that "One message at a time" gives, until it goes or is no longer due; mails for other chats SHALL NOT wait. One line SHALL be logged for the notice at its first definite failure, and none at its later failures, also across a restart. When Orca refused a mail for a named chat that a good list of the bot's chats no longer has, there SHALL be no further try to that chat: its name goes, and the notices still unread for that name follow the routing to the bot's Home Chat, in their order, as "A deleted Orca chat gives up its name" says. When a try has an uncertain outcome, it SHALL count as the notice's possible delivery, as "A wake whose outcome is uncertain gets one more reminder" says. While its tries go on, the notice SHALL stay unread for the bot's inbox action, and a read there SHALL end them.

#### Scenario: Orca refuses for a while, then takes A, then B

- **WHEN** Orca refuses the mail of notice A at minutes 0, 1 and 2, notice B comes for that chat at minute 1, and Orca takes A's try at minute 3
- **THEN** one line SHALL be logged for A, at minute 0 only; B's mail SHALL wait and be sent right after Orca took A; and the bot SHALL get A, then B

#### Scenario: A is refused until it expires

- **WHEN** Orca refuses every try of notice A until A expires, and notice B waits behind it
- **THEN** the tries of A SHALL end when A expires, and B's mail SHALL then be sent

#### Scenario: A read while the tries go on

- **WHEN** the tries of notice A go on, and the bot's inbox action reads A
- **THEN** the tries SHALL end, and the next mail for that chat SHALL be sent

#### Scenario: A deleted named chat

- **WHEN** Orca refuses the mail of notice A for `kq/review`, and a good list of the bot's chats no longer has that chat
- **THEN** no further try SHALL go to that chat, its name SHALL go, and A and the notices behind it SHALL go to the bot's Home Chat by the usual routing, in their order

#### Scenario: Other chats do not wait

- **WHEN** the mail of notice A for `kq/home` is refused, and a notice for `kq/review` comes
- **THEN** the mail for `kq/review` SHALL be sent at once

#### Scenario: A try with an uncertain outcome

- **WHEN** a try of notice A gives no result in 60 s
- **THEN** it SHALL count as A's first possible delivery, and A SHALL get one more mail 5 minutes later, or at once before a newer notice's mail for that chat, and no more after it

#### Scenario: A restart between tries

- **WHEN** the mailroom stops after a refused try of notice A, and another mailroom holds the lease a minute later
- **THEN** that mailroom SHALL go on trying A each minute, with no second log line, and newer mails for that chat SHALL still wait behind A

## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued line of the plugin SHALL wait in a chat: while one waits and does not count as lost (see "A Codex chat that is not loaded is woken too"), no other SHALL be queued to that chat, and the waiting line SHALL count for later notices too, because the turn that it starts reads the whole inbox. Once the line has started a turn, none SHALL be queued again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queued line that starts when its chat has no unread notice left SHALL be stopped by the plugin's prompt hook before the model runs. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, be tried once more one minute later, as "A first wake that definitely failed is tried once more" says, and leave the notice unread and eligible for the next-turn hint meanwhile and after a second failure. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; that notice SHALL get one more reminder, by the hook after a tool call of a running turn or else by the retry 5 minutes later when no read followed, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat by that round; in both cases those notices SHALL get one more reminder, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of their own, stay unread for that chat's `inbox`, and be counted by later hints.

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
- **THEN** one line SHALL be logged, the notice SHALL stay unread, the wake SHALL be tried once more one minute later, and when that fails too the chat SHALL show the hint at its next turn

#### Scenario: Queue times out

- **WHEN** a notice arrives for name `kq` on Codex and queueing the wake times out
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, by the hook after a tool call of a running turn or else by the retry 5 minutes later when no read followed, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Queue outcome unknown on signal, output overflow or server close

- **WHEN** `codex queue` is terminated by any signal, exceeds the child output limit, or is stopped because the process that runs the mailroom stops (the app closed that tool server, or the background process ends)
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, by the hook after a tool call of a running turn or else by the retry 5 minutes later when no read followed, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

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
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get one more reminder, by the hook after a tool call of a running turn or else by the retry 5 minutes later when no read followed, and no other hint of their own, stay unread for `inbox`, and be counted by later hints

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

### Requirement: A Codex chat that is not loaded is woken too

Codex starts a queued message only in a chat that the ChatGPT app has loaded. On macOS, when a queued line has waited 30 seconds in a chat, the Codex mailroom SHALL load that chat once for that line, by opening the link `codex://threads/<chat id>` in the background. It SHALL do so only while the chat still has an unread notice, and only when that chat had no prompt, made no `inbox` call and took no name in the last 5 minutes: until then the chat can be busy with a turn, after which the line starts by itself. Right before it opens a chat, it SHALL ask which app is in front, and how long nobody has used the keyboard or the mouse. While ChatGPT is in front or does not run, while somebody used either in the last 5 seconds, or while a question gets no clear answer, it SHALL open nothing and ask again later. ChatGPT can bring itself to the front when it gets the link. When it is in front within 3 seconds after the opening, the mailroom SHALL at once bring back the app that was in front before, and SHALL do so at most once for each opening. It SHALL move nothing once those 3 seconds are over, when somebody used the keyboard or the mouse since it asked for the 5 seconds without input, when another app than ChatGPT is in front, when the Mac was locked at the opening (the login window or the screen saver was in front), or when a question gets no clear answer. None of this SHALL need a permission of macOS, and wakes for other chats SHALL go on meanwhile. It SHALL open at most one chat in 30 seconds. A chat id that is not a UUID SHALL never be opened. A line that has not started one hour after its chat was opened, or one hour after it was queued when its chat was never opened, SHALL count as lost, so that a later notice can queue a new one. A clock that is set back once SHALL NOT make any of these times more than three times as long. A failed open SHALL be logged in one line and tried once more one minute later, under all the rules above on the front app, on input and on the time between openings, while the line still waits and the chat still has an unread notice. A second failed open SHALL be logged in one line and not repeated for that line. Only the mailroom that holds the lease SHALL open a chat.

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

- **WHEN** a queued line has not started an hour after it was queued, for example because the user deleted it, and its chat was not opened because ChatGPT stayed in front or the chat was in use all the time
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

#### Scenario: An opening fails

- **WHEN** the opening of a chat for a line fails, and one minute later the line still waits and the chat still has an unread notice
- **THEN** the opening SHALL be tried once more, as soon as ChatGPT is not in front, nobody used the keyboard or the mouse for 5 seconds and no other chat was opened in the last 30 seconds; when it fails too, it SHALL be logged and not tried again for that line

### Requirement: Antigravity plugin in the desktop app only

The Antigravity plugin SHALL work in chats of Google's Antigravity desktop app only. Its mailroom SHALL run while the app runs, whether or not a chat is open. The plugin SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) whenever any `ORCA_` environment variable is set (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `agy` command line. Starting the Antigravity desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. A notice SHALL reach an idle chat it is for by the path docs/design.md names, with no desktop notification. A lookup failure or a definite send failure SHALL be tried once more one minute later, as "A first wake that definitely failed is tried once more" says, and SHALL leave the notice unread and eligible for the next-turn hint meanwhile and after a second failure. When a wake send's outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the sidecar stops — or a mailroom takeover happens before or during the send, one line SHALL be logged; when that send was the notice's first possible delivery to that chat, it SHALL get one more reminder, one more plain send 5 minutes later while it is still unread and routed there, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a takeover before the send, nothing SHALL be sent, and the notice SHALL stay unread for `inbox` and be counted by later hints. To identify the calling chat and keep a woken chat from waiting for the owner, the plugin's PreToolUse ticket hook SHALL act only on `whoami`, `send` and `inbox` of this plugin's own server (exact lazy `ServerName` and `ToolName`, or exact eager tool names), answering `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules, per Google's docs), and SHALL print nothing for `friends`, other servers or near names. Setup SHALL tell the owner once about allowing `friends` only and how to take that back, and the install ask to the owner SHALL state that the plugin approves its own three tools.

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

- **WHEN** a notice arrives for name `kq` whose Antigravity chat is open and idle, and no wake path works for such a chat
- **THEN** no turn SHALL start, and the chat SHALL get the hint at its next turn

#### Scenario: Lookup or send fails definitely

- **WHEN** a notice arrives for name `kq` whose Antigravity chat is open and idle, and the lookup or the send fails definitely
- **THEN** one minute later the wake SHALL be tried once more; when that fails too, no turn SHALL start, and the chat SHALL get the hint at its next turn

#### Scenario: Closed chat

- **WHEN** a notice arrives for name `kq` whose recorded Antigravity chat has been closed while the app runs
- **THEN** no turn SHALL start in that chat, and the notice SHALL stay unread for `kq`

#### Scenario: PreToolUse ticket hook scope and setup notice

- **WHEN** the Antigravity PreToolUse hook sees `call_mcp_tool` for this server's `whoami`, `send` or `inbox` (exact lazy `ServerName` and `ToolName`, or exact eager names) versus `friends`, another server, or a near name
- **THEN** it SHALL answer `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules) only for those three tools and print nothing for every other call; setup SHALL tell the owner about allowing `friends` only and how to take it back, and the install ask SHALL state that the plugin approves its own three tools

#### Scenario: Send outcome unknown

- **WHEN** `agentapi send-message` times out, is terminated by any signal, exceeds the child output limit, or is stopped because the sidecar stops, or a takeover happens before or during the send
- **THEN** one line SHALL be logged, the notice SHALL get one more plain send 5 minutes later while it is still unread and routed there, unless that send was already its second possible delivery, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Antigravity underneath starts with any `ORCA_` environment variable other than the computer-use launch variables set (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Antigravity plugin, and SHALL NOT start an Antigravity mailroom

#### Scenario: Command line

- **WHEN** the owner runs `agy` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off

### Requirement: Orca plugin is Orca's mailroom

The Orca plugin SHALL run the mailroom for the `orca` identity inside the Orca app. Orca bots on one computer talk to each other by Orca mail, not through this plugin. It SHALL deliver each notice for an Orca bot, from another harness or from Orca on another computer, through Orca's own mail, wrapped as in the inbox, to the chat the routing picks: for `home`, the bot's Home Chat; for a named chat, the Orca chat that name maps to in the plugin's local map, with `orca orchestration send --to bot:<id> --chat <chat id>`. That mail wakes an idle chat (tested 2026-12-19 for the Home Chat and a named chat). Orca's plugin host API has no way to deliver mail into a bot chat, and the plugin's worker has no sender of its own, so the worker SHALL send that mail from a background terminal it opens itself. The notice text SHALL reach that send only as a file, never on the command line. The notice SHALL count as read only when the send exits 0 and its result reads `ok: true` with a message id. Only a confirmed refusal (a non-zero exit with a readable `ok: false` and an error code), or a failure before anything was sent, SHALL release the claim and leave the notice unread, and SHALL be tried again each minute, with newer mails for that chat behind it, until it goes or is no longer due, as "An Orca mail that definitely failed is tried each minute" says, except for a named chat that was deleted; any other result, one that cannot be read, or no result in 60 s SHALL keep the claim, as docs/design.md says, and, when it was the notice's first possible delivery to that chat, SHALL get one more mail 5 minutes later while the notice is still unread, unexpired, from a friend and routed there, as "A wake whose outcome is uncertain gets one more reminder" says. Before a mail of a newer notice goes to that chat, such a second try or one more mail of an older notice SHALL go first, at once, as those two requirements say. The Orca plugin SHALL learn the calling Orca chat only as the identity requirement allows; where it cannot, the chat SHALL count as temporary. A worker of a bot SHALL count as a chat with no identity. An Orca bot's name SHALL be its folder name under `~/.orca/bots/`, and only a bot that Orca lists as a bot home, and whose folder name fits the rule for a name, SHALL count as an Orca bot. Every Orca bot SHALL hold `<bot>/home`, its Home Chat, without `whoami`; in another own chat of the bot, `whoami` SHALL name that chat's own bot and a chat name other than `home`, or be refused. Orca bots SHALL be able to send notices and to see their own address and friends. Orca's setup SHALL ask for the fallback as every setup does; a name that is no Orca bot goes to the fallback's Home Chat. Installing it SHALL need the owner's approval in Orca.

#### Scenario: Notice to an Orca bot

- **WHEN** a Claude Code agent sends a notice to `owner/mac-mini/orca/kq`
- **THEN** the Orca bot `kq` SHALL receive it as Orca mail in its Home Chat, wrapped as outside information

#### Scenario: Notice to a named Orca chat

- **WHEN** an Orca chat of bot `kq` has taken `kq/review`, and a Claude Code agent sends a notice to `owner/mac-mini/orca/kq/review`
- **THEN** it SHALL be sent as Orca mail to that chat's Orca chat id, not to the Home Chat

#### Scenario: Orca mail refused

- **WHEN** Orca refuses the plugin's send for a notice to an Orca bot, and the send exits non-zero with a readable `ok: false` and an error code
- **THEN** the claim for that chat SHALL be released, the notice SHALL stay unread, its mail SHALL be tried again each minute until Orca takes it or the notice is no longer due, and one line SHALL be logged for it at the first refusal only; when the notice was for a named chat that was deleted, there SHALL be no second try to it, and the notice SHALL go to the bot's Home Chat (see "A deleted Orca chat gives up its name")

#### Scenario: Orca send result unreadable

- **WHEN** the plugin's send for a notice to an Orca bot gives a result that cannot be read, or none in 60 s
- **THEN** the notice SHALL stay unread, its claim for that chat SHALL stay, and, when that mail was its first possible delivery to that chat, 5 minutes later, while the notice is still unread and routed there, one more mail of it SHALL be sent, and no more

#### Scenario: Orca chat names another bot

- **WHEN** a chat of the Orca bot `kq` calls `whoami` with bot `kc`
- **THEN** the call SHALL be refused, and the chat's identity SHALL stay as it was

#### Scenario: Worker of an Orca bot

- **WHEN** a worker of the Orca bot `kq`, running in `kq`'s home folder, calls `whoami` with `kq`
- **THEN** the call SHALL be refused, and the worker SHALL be able to send only with a reply-to

#### Scenario: Orca bot sends

- **WHEN** the Orca bot `kq` sends "done, see the pull request" to the name `qa` on Claude Code
- **THEN** the Claude Code chat holding `qa/home` SHALL read that exact text with `inbox`

### Requirement: A stopping Orca mailroom ends its delivery

When the Orca mailroom stops, it SHALL start no new delivery, SHALL end the one that is under way by closing its terminal, and SHALL wait for that round to end before it gives up the lease and closes its store. A result that is there already SHALL count as usual. Without one, the outcome SHALL be uncertain: the claim and the attempt stay, one line is logged, the notice stays unread for the bot's inbox action, and, when that send was the notice's first possible delivery to that chat, the mailroom that holds the lease sends one more mail of it while it is still unread and routed there, 5 minutes later at the latest, or at once before a mail of a newer notice for that chat, as "A wake whose outcome is uncertain gets one more reminder" says. The mailroom SHALL wait at most 2 s for Orca to answer about that terminal, and nothing of the round SHALL be written after the lease is given up.

#### Scenario: Orca mailroom stops during a send

- **WHEN** the Orca mailroom stops while a notice for `kq` is being sent as Orca mail and no result is there
- **THEN** the send's terminal SHALL be closed, one line SHALL be logged, the claim SHALL stay, the notice SHALL stay unread, no other notice SHALL be sent, and only then SHALL the lease be free; when that send was its first possible delivery to that chat, the mailroom that holds the lease 5 minutes later SHALL send one more mail of it, once, while it is still unread and routed there, and when it was its second, nothing more SHALL follow

#### Scenario: Orca dies during a send

- **WHEN** Orca or the plugin's worker dies while a notice is being sent, so that nothing reads from or writes to the mailroom any more
- **THEN** the mailroom SHALL end by itself with the lease free, the file with the notice's text removed, the claim kept and the notice unread

### Requirement: A stopped Claude Code home chat is reopened when the Mac is idle

The Orca plugin's worker SHALL, every 5 minutes while Orca runs and heyfleet is set up for Orca itself (a pass runs on the Node that this setup recorded), with no two passes at once, look for Claude Code desktop chats on this Mac that hold a name's `home` and whose listener has stopped: no live waiter is recorded and the chat's recorded Claude Code process is not alive, at two looks at least 60 s apart. A recorded waiter whose time ended more than a minute ago SHALL NOT count as live, also when its process number is in use. A chat with no process recorded SHALL count as unknown and be skipped. It SHALL reopen a chat only when, checked again right before the reopen with nothing in between, the Claude app is running (it SHALL never start it), Claude is not the front app, the Mac has had no keyboard or mouse input for at least 10 minutes, Claude's chat records lie under exactly one account folder, the system clock has not moved backwards and has not jumped more than 30 seconds since the attempt was recorded, the chat was not reopened or tried in the last hour (a clock that is set back makes this hour longer by as much), and the app's own record of it is the only match for its current ids, can be read, is not archived, and shows no turn cut short by the app quitting. A chat that fails a check while candidates are picked SHALL be skipped and the pass SHALL go on to the next; if a check fails during the last checks right before the reopen, the pass SHALL remove the attempt and end without trying another chat in that pass. It SHALL reopen at most one chat per pass, with the app's link `claude://code/continue?session=<the app's local id>` and nothing else: no prompt, no typing, no click. About 15 s after the reopen it SHALL put the screen back: hide Claude if it was hidden before, and bring back the app that was in front; if keyboard or mouse input came after the reopen, it SHALL leave the screen as it is. The reopen itself SHALL cost no model turn when the chat has no work due (whether one with work due, such as a schedule, runs a turn is not tested): the reopened chat's waiter SHALL be armed by a SessionStart hook on `resume` and SHALL wake it only as a waiter armed by Stop does, and once more for a notice that a waiter of the session before claimed with no prompt and no tool call after it, while that notice is still unread, unexpired, from a friend and routed to that chat, as "A wake whose outcome is uncertain gets one more reminder" says. A named chat, a chat with no identity, and a chat the owner archived or deleted SHALL never be reopened. docs/design.md, "Reopening a stopped Claude Code home chat when the Mac is idle", gives how each check is made.

#### Scenario: Stopped home chat, nobody at the Mac

- **WHEN** the app has stopped the session of the chat holding `kq/home`, its stopped process is recorded, Claude is running and hidden, Chrome is in front, and the Mac has had no keyboard or mouse input for 12 minutes
- **THEN** the worker SHALL open that chat's continue link once; the same chat SHALL start its process with no turn and listen again; and about 15 s later Claude SHALL be hidden and Chrome in front again

#### Scenario: A wake-on notice after the reopen

- **WHEN** a notice for `kq` waits unread, still eligible, routed to the chat holding `kq/home` and not yet announced in it, and that chat has been reopened as above
- **THEN** its SessionStart waiter SHALL claim it and wake the chat with the hint, as a waiter armed by Stop would

#### Scenario: Notice claimed before the stop

- **WHEN** the chat's waiter claimed a notice just before the app stopped the session, and the chat is then reopened
- **THEN** when no prompt and no tool call followed that claim in the stopped session, and the notice is still unread, unexpired, from a friend and routed to that chat, the reopened chat SHALL be woken once with the fixed hint for that notice, as its second reminder; otherwise it SHALL get no hint for it; in both cases the notice SHALL stay unread for its next inbox call

#### Scenario: Owner at the Mac

- **WHEN** the chat holding `kq/home` has stopped, and the Mac had keyboard or mouse input 4 minutes ago
- **THEN** nothing SHALL be opened, shown or brought forward

#### Scenario: Owner comes back just before the reopen

- **WHEN** a pass has chosen the stopped chat holding `kq/home` after 12 idle minutes, and the owner moves the mouse while the pass records its attempt
- **THEN** the pass SHALL NOT open the link, SHALL remove that attempt, and SHALL end the pass

#### Scenario: Owner comes back during the reopen

- **WHEN** the worker has opened the continue link, and the owner moves the mouse 5 s later
- **THEN** the worker SHALL NOT hide Claude or switch apps at 15 s

#### Scenario: Claude in front

- **WHEN** the chat holding `kq/home` has stopped, the Mac is idle, and Claude is the front app, showing another chat
- **THEN** nothing SHALL be opened, and Claude SHALL keep showing that chat

#### Scenario: At most once an hour

- **WHEN** the chat holding `kq/home` was reopened 30 minutes ago and has stopped again
- **THEN** it SHALL NOT be reopened before an hour has passed since that reopen

#### Scenario: Turn running

- **WHEN** the chat holding `kq/home` has no live waiter because a turn is running, and its Claude Code process is alive
- **THEN** it SHALL NOT be reopened

#### Scenario: Process not recorded

- **WHEN** the chat holding `kq/home` has no live waiter and no process recorded for it
- **THEN** it SHALL NOT be reopened

#### Scenario: Archived or deleted chat

- **WHEN** the owner archived the chat holding `kq/home` in the app, or deleted it, and its session has stopped
- **THEN** it SHALL never be reopened, also after the Mac has been idle for hours

#### Scenario: A skipped chat does not hold up another

- **WHEN** the stopped chat holding `kq/home` is archived, and the stopped chat holding `qa/home` passes every check
- **THEN** the pass SHALL skip `kq/home` and reopen `qa/home`, once

#### Scenario: Turn cut short by a quit

- **WHEN** the app's record of the stopped chat holding `kq/home` shows a turn its quit cut short
- **THEN** it SHALL NOT be reopened

#### Scenario: Ids changed

- **WHEN** the app's record that lists the chat's `session_id` holds it only among its earlier ids, or names another local id than the one recorded
- **THEN** it SHALL NOT be reopened

#### Scenario: Claude not running

- **WHEN** the chat holding `kq/home` has stopped, the Mac is idle, and the Claude app is not running
- **THEN** nothing SHALL be opened, and Claude SHALL NOT be started

#### Scenario: Named chat

- **WHEN** the chat holding `kq/review` has stopped, and the Mac is idle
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

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the mailroom SHALL try to bring the wake into the running turn at its next step, as an urgent message of the user can, so that it starts no turn of its own afterwards, unless the user paused the queue or the turn was making its last model call, as message-delivery "A reminder for a chat in a turn comes at its next step" says. Each line of ours SHALL end with a short random tag, such as `(ref 7f3a2c)`, new for each line, which carries nothing of the notice. After a send that ended well, the mailroom SHALL find its own line in the chat's queue in the app: by the id that `github session send` gives for the queued item, where it gives one, or else as the one item whose text is exactly its line with that tag. It SHALL move that one item, named by its id, into the running turn, and keep its id with the tag. When more than one item holds the tag, it SHALL move and remove none of them. An item that does not hold a tag of ours SHALL never be moved or removed. Right before each move and each removal, the mailroom SHALL list the queue again and check that the item is still there with exactly its line and tag; the moment between that check and the app's action is a limit that it cannot close. When the move is not confirmed, the mailroom SHALL keep, for that chat, the id of that item and its line with the tag, and nothing else. After a later move in that chat that the app's answer confirms, the mailroom SHALL remove from that queue, each named by its id, every item whose id it kept for that chat and whose text is still exactly the line it kept, with its tag: an older line of ours, which the line just moved makes needless, because that line counts every unread notice and `inbox` gives them all. It SHALL move first and remove after. It SHALL remove no other item: an item that it did not find right after its own send, one whose text was changed, one without its tag, and every item whose tag another item also holds SHALL stay. When the app's answer does not confirm the move, it SHALL remove nothing. A kept id SHALL go once its item is removed or no longer in the queue, and after 24 hours at the latest. It SHALL move or remove nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing in the app's queue: the wake SHALL count as sent, nothing more SHALL be moved or removed, and a line of ours that is still queued starts a turn once the running one ends and the queue is not paused. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, SHALL end with its tag, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and SHALL be tried once more one minute later, as "A first wake that definitely failed is tried once more" says; meanwhile, and after a second failure, the notice SHALL stay unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; that notice SHALL get one more reminder, the retry 5 minutes later when no read followed, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat by that round; in both cases those notices SHALL get one more reminder, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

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

- **WHEN** a notice arrives for name `kq` on Copilot under the same conditions, but the chat that holds `kq/home` is in a turn, the queue is not paused, the turn goes on with a tool, and the user has a message of their own in that chat's queue
- **THEN** within one minute the fixed line SHALL be sent and moved from the queue into the running turn, no further turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: An older line of ours still waits

- **WHEN** a Copilot chat in a turn has in its queue an older line of ours, whose id the mailroom kept when its move was not confirmed, and a message of the user, and a new notice's line is sent and its move is confirmed
- **THEN** after that move the older line SHALL be removed by its id, no turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: The user's copy of our line

- **WHEN** the user queued a copy of a line of ours, its tag included, and a new line of ours is moved into the running turn
- **THEN** the user's item SHALL stay in the queue, and so SHALL our line with the same tag

#### Scenario: The user copies our new line at once

- **WHEN** the user queues a copy of our new line, its tag included, before the mailroom lists the queue after its send, and the send gave no id of the queued item
- **THEN** the mailroom SHALL move and remove neither item, and our line SHALL start a turn after the running one

#### Scenario: An item without our tag

- **WHEN** an item in the queue has the words of a line of ours but no tag of ours
- **THEN** the mailroom SHALL never move or remove it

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
- **THEN** one line SHALL be logged, the wake SHALL be tried once more one minute later, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` times out
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, the retry 5 minutes later when no read followed, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, the retry 5 minutes later when no read followed, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home` with no earlier wake still outstanding for it, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat, either before `github session send` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get one more reminder, the retry 5 minutes later when no read followed, sent by the mailroom that holds the lease then, and no other hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed and any `ORCA_` variable other than the computer-use launch variables present (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools, hooks print `{}`, no mailroom, nothing opened in the store)
