## ADDED Requirements

### Requirement: A Codex chat in a turn gets its reminder after a tool call

The Codex plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Codex app. For each chat the plugin SHALL keep a record of the reminders that each notice got there, with how and when, apart from the claims of a wake. It SHALL hold only ids, kinds and times, and no notice text. It SHALL be kept by the chat's id, so that it stays when the name moves to another chat and comes back. The entry of a notice SHALL go when that notice is read or deleted, and after 7 days at the latest.

Each notice SHALL have at most two reminders in a chat on its own account, a first and a second, as "How the tries and reminders of a notice are counted" says; the reminder of a later notice MAY count it in its number. A reminder SHALL be spent, and so count as shown there, when one of these shows the notice to the chat's AI: the prompt hint at a prompt, the hook's tell after a tool call, or the start of a line of ours. Each of them SHALL spend, for every notice current for that chat, the reminder that is due there: its first when that is not spent, or else its second once that has come due and is not spent. All lines of ours SHALL count alike: `Again.` at the end of a retry's line is only its wording, and the start of any line of ours spends what is due at that moment, whichever notice it was queued for (AI, after the fourth review).

A line of ours that starts and spends nothing SHALL be stopped by the prompt hook before the model runs, also when other mail is unread. A line that waits in the queue has shown nothing. The hook and the prompt hook SHALL each check and spend in one transaction, so that no reminder is spent twice. The hook SHALL add the fixed hint of the prompt hook, which starts with `heyfleet: N unread for <name>`, to the running turn as `additionalContext`, once for all that it spends in that call, and SHALL carry no notice text; it SHALL show nothing when nothing is due. Before a second reminder, the notice SHALL be checked again to be current for that chat. The mailroom SHALL queue a line to a chat each time a reminder of a current notice comes due there and is not spent: a first line when the notice comes, and a retry's line when its second comes due. It SHALL do so whether or not another line of ours waits in that chat, and SHALL never wait for a waiting line or count on it, because the user may have deleted it and its start may not be seen; a line that finds nothing due at its start is stopped (AI, after the fourth review). The hold of one waiting line that "Codex plugin in the Codex app" still names on main is taken away by `announce-an-unread-wake-again` before this is built (design decision 11).

The second reminder SHALL come due 5 minutes after the first was spent when no read of that chat followed, as "A wake that nobody read is retried once" says, or at once after a first wake whose outcome is uncertain, as "A wake whose outcome is uncertain gets one more reminder" says; such a wake counts as the first. In both cases the retry's line SHALL be queued 5 minutes after the first.

The plugin sees that a line of ours started only through its prompt hook. A line of ours can start with no record: while the plugin's hooks do not run, for example before the user trusted them again after an update, or while the prompt hook cannot reach the store within its time limit. Such a line may have shown its notices to the chat's AI with nothing spent, so that a later reminder would be a third time that the AI sees them; and counting such a line as shown would count a reminder that the AI may never have seen. Which of the two this requirement takes is not decided: it SHALL go back to the maintainer before any code of step 7 (design decision 24).

The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing where the plugin is off: inside Orca, and in the standalone Codex command line where Codex lets the plugin tell the difference, with the known limits that "Codex plugin in the Codex app" names. It SHALL add nothing in a chat with no name, and nothing when it cannot read the store within its time limit; those notices then wait for the queued line. Whether the hook records what it spends before or after its answer, and what a hook that is stopped between the two leaves, is not decided: a record before an answer that never came spends a reminder that the AI did not see, and an answer before its record can show a notice that is then shown again. It SHALL go back to the maintainer before any code of step 7 (design decision 24). The hook runs only once the user has trusted the plugin's hooks again in the Codex app after the update that brings it; until then the queued line works as before. That the model gets the hook's text in the running turn is not yet seen.

#### Scenario: A tool call in a running turn

- **WHEN** a notice for `kq` is stored while the Codex chat holding `kq/home` is in a turn, its line waits in the queue, and a tool call ends after that
- **THEN** the hook SHALL add the fixed hint for `kq` to the running turn after that call, spending the notice's first reminder, with no notice text, and the turn SHALL go on (not yet seen)

#### Scenario: The next tool call

- **WHEN** the hook spent a notice's first reminder in a running turn, and the turn makes another tool call less than 5 minutes later, before the chat reads
- **THEN** the hook SHALL add nothing for that notice

#### Scenario: A tool call after the second came due

- **WHEN** the hook spent a notice's first reminder at minute 0, no read of that chat follows, and a tool call of the same turn ends at minute 6
- **THEN** the hook SHALL show the notice once more, spending its second reminder, and nothing more SHALL show it on its own account

#### Scenario: The hook comes before the queue

- **WHEN** a notice is stored, and a tool call of the running turn ends before the mailroom queued a line for it
- **THEN** the hook SHALL show the notice, and the mailroom SHALL queue no first line for it

#### Scenario: The line after a turn in which everything was shown

- **WHEN** the hook spent the first reminder of every current notice of the chat in its running turn, the chat read them all, some of them or none, and the first line queued for them starts after the turn, less than 5 minutes after the tell
- **THEN** the prompt hook SHALL stop that line before the model runs

#### Scenario: No read after the tell

- **WHEN** the hook spent a notice's first reminder in a running turn, and no read of that chat follows
- **THEN** its second reminder SHALL come due 5 minutes after that tell and SHALL be spent once, by whichever shows it first: the hook after a tool call, the prompt hint, or the start of a line of ours; after that nothing SHALL show it on its own account

#### Scenario: A partial read

- **WHEN** a first line of ours started and spent the first reminders of notices A and B, the chat reads only A, and notice C is stored during that turn
- **THEN** after the next tool call the hook SHALL show C, and SHALL show nothing for B until B's second reminder comes due

#### Scenario: Two lines that look alike

- **WHEN** a line of ours queued for notice A waits; A expires; notice B comes and a line with the same words is queued for it; and A's old line then starts
- **THEN** that start SHALL spend B's first reminder, and B's own line SHALL be stopped when it starts

#### Scenario: A line spent for A still runs for B

- **WHEN** notice A got its first reminder at minute 0 and B at minute 2, nobody reads, A's retry's line is queued at minute 5, the hook spends A's second a few seconds later, B's retry's line is queued at minute 7, and A's retry's line starts at minute 8
- **THEN** that start SHALL spend B's second reminder, which came due at minute 7, and B's retry's line SHALL be stopped when it starts

#### Scenario: A deleted line

- **WHEN** notice A got its first reminder at minute 0 and B at minute 2, nobody reads, and A's retry's line, queued at minute 5, is deleted by the user
- **THEN** B's retry's line SHALL still be queued at minute 7; A's second reminder stays due, and whichever shows them first, the hook, the prompt hint or the start of B's line, SHALL spend the seconds of A and B together

#### Scenario: A retry whose reminder was spent

- **WHEN** the retry's line for notice A was queued at minute 5, a tool call of the running turn ends a second later and the hook spends A's second reminder, and the retry's line starts after the turn while no reminder is due in that chat
- **THEN** the prompt hook SHALL stop that line before the model runs

#### Scenario: A new notice when a line starts

- **WHEN** the retry's line for notice A starts while A's second reminder is due, and notice B came after A's first reminder and has had no reminder yet
- **THEN** the start SHALL spend A's second reminder and B's first, B's own first line SHALL be stopped when it starts, and B's second SHALL come due 5 minutes after that start

#### Scenario: The name moves to another chat

- **WHEN** notices were shown in a chat, and another chat then takes that chat's name
- **THEN** those notices SHALL count as not yet shown in the new chat, which SHALL get its own first reminder; when the name comes back to the first chat, the reminders spent there SHALL still count, so that no chat gets a third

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

The Claude Code plugin SHALL have a `PostToolUse` hook that runs after each tool call in a chat of the Claude desktop app. When that chat holds a name, and a notice is current for it, as "How the tries and reminders of a notice are counted" says, stored locally, and not yet claimed in that chat, the hook SHALL claim it for that chat and add the fixed hint to the running turn as `additionalContext`. It SHALL share that claim with the waiter and the prompt hook: a notice that one of them claimed first SHALL NOT be claimed or shown by the hook, so that each notice is announced once in that chat, as message-delivery says, apart from the one more hint at the next session start that "A wake whose outcome is uncertain gets one more reminder" gives. The hint SHALL be the fixed hint of the prompt hook and the waiter, which starts with `heyfleet: N unread for <name>`, and SHALL carry no notice text. The hook SHALL never stop, block or change the tool call or its result. It SHALL add nothing in a chat with no name, in the `claude` command line, inside Orca, and when it cannot read the store within its time limit; those notices then wait for the waiter. Whether the hook records its claim before or after its answer, and what is left when the chat's AI never sees that answer, because the hook was stopped between the two or the app stopped the session right after it, is not decided: a claim before an answer that never came leaves a notice that the AI did not see and that nothing tells again, and an answer before its claim can tell a notice that the waiter tells too. It SHALL go back to the maintainer before any code of step 9 (design decision 24).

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

### Requirement: How the tries and reminders of a notice are counted

This requirement holds in GitHub Copilot, Codex, Antigravity and Orca, and in Claude Code where it names it. A notice SHALL be current for a chat when `core/notices.js` takes it as an unread notice of that chat: unread, unexpired, routed to that chat, and, for a notice or the end of a job from another side, from a friend now. A report of Heyfleet itself has no sender on another side and needs no friend. Every check again that this change names SHALL use that rule, and nothing narrower.

A try SHALL be one run of the app's command for a chat, or in Orca one mail. It SHALL be recorded right before its dispatch, by the mailroom that holds the lease, in the transaction that checks the lease, and SHALL count from that record. A takeover, a stop or a crash before that record leaves no try: nothing was sent, and the mailroom that holds the lease then SHALL give those notices their wake as if they had not been picked (AI, after the fourth review). Once recorded, a try's outcome is one of three. It went out: the command ended well, or Orca took the mail. Its outcome is uncertain: a time limit, termination by any signal, child output over the limit, a stop of the process that runs the mailroom, a lease lost while it ran, or a try that was recorded and not seen to end; in Orca also a result that cannot be read, or none in 60 s. It definitely failed: nothing was sent, as each app's requirement names it.

A possible delivery SHALL be a try that went out or whose outcome is uncertain. In Codex, where a queued line shows nothing until it starts, a line that was queued SHALL count once it spends a reminder, as "A Codex chat in a turn gets its reminder after a tool call" says, and a queue whose outcome is uncertain SHALL count as spending the reminders for which its line was queued. A definite failure SHALL be no possible delivery and no reminder: it showed the notice to nobody. It SHALL be tried again only by its own series: a first wake in Codex, GitHub Copilot and Antigravity once more one minute later, as "A first wake that definitely failed is tried once more" says, and every Orca mail each minute, as "An Orca mail that definitely failed is tried each minute" says. Outside Orca, a definite failure of any other try ends that try, and the notice waits for the hint, the next session start or `inbox`, as its app's requirement says.

Each notice SHALL have at most two possible deliveries to a chat on its own account. The store SHALL keep their count with the notice and the chat's id, so that a third is never scheduled or sent, also after a restart, a stop or a takeover. A try SHALL count for each of its notices by that notice's own count: a try that is cut off is that notice's next possible delivery, its first or its second. One try MAY serve several notices, such as the retry of notice A that is also the first wake of notice B, which came in that round. When it went out, it is A's second possible delivery and B's first, and B's retry follows 5 minutes later. When its outcome is uncertain, it is A's second, which earns nothing more, and B's first with an uncertain outcome, which earns B its one more reminder. When it definitely failed, it is neither: B's first wake is tried once more one minute later, and A keeps its count, as a retry that failed does (AI, after the fourth review). When the first possible delivery went out, the second is the retry of "A wake that nobody read is retried once" in GitHub Copilot and Codex, and Antigravity and Orca have none, as today. When the first possible delivery had an uncertain outcome, the second is the one more reminder of "A wake whose outcome is uncertain gets one more reminder". An uncertain outcome of the second SHALL earn nothing more. A try that went out or whose outcome is uncertain SHALL end its one-minute series.

Each due try and each due reminder SHALL be recorded before it is sent, and whichever mailroom holds the lease when it is due SHALL send it, once. Before each try and each second reminder, the notice SHALL be checked again to be current for that chat; otherwise it SHALL be dropped for that chat, and a chat that the routing now picks gets the notice by its own first wake. A read SHALL end what is due in two ways. The retry of "A wake that nobody read is retried once", after a first possible delivery that went out, ends at a read of that chat, as that requirement says. All else that is due ends only at the read of that notice by the chat that the routing picks: the second try of a failed first wake, the further tries of an Orca mail, and the one more reminder after an uncertain outcome in every app, also where GitHub Copilot and Codex send it as their retry; a read of other notices does not end them (AI, after the fourth review: P18 gives that reminder while the notice is still unread).

The rows for this SHALL hold only ids, counts and times, and no notice text. A due try or reminder SHALL go when it was made or is no longer due. The count of possible deliveries of a notice to a chat SHALL stay until that notice is read or deleted, or expires, at most 7 days after it came: also after its tries end, after a restart, and while another chat holds the name, so that no third is sent when the name comes back. These rows use the attempt rows that exist where they serve; how they are kept is an AI choice.

#### Scenario: A report alone

- **WHEN** a report of Heyfleet itself is the only unread message for a Copilot chat, and its first wake definitely fails
- **THEN** it SHALL be tried once more one minute later, as a notice would, and when that try goes out and no read follows, its retry SHALL come 5 minutes later

#### Scenario: The second try is cut off

- **WHEN** a first wake of notice A definitely failed, its second try was recorded at minute 1, and the mailroom stops while it runs
- **THEN** no third try of that series SHALL follow; the second try SHALL count as A's first possible delivery with an uncertain outcome, and A SHALL get one more reminder, as "A wake whose outcome is uncertain gets one more reminder" says

#### Scenario: Two uncertain outcomes

- **WHEN** the first possible delivery of notice A had an uncertain outcome, and its one more reminder had an uncertain outcome too
- **THEN** nothing more SHALL be scheduled or sent for A on its own account, and A SHALL stay unread for `inbox` and be counted by later hints

#### Scenario: A definite failure is no possible delivery

- **WHEN** an Orca mail of notice A had no result in 60 s, its one more mail is refused at minute 5, and a try of it at minute 6 gives no result
- **THEN** the refusal SHALL count for nothing, the try at minute 6 SHALL be A's second possible delivery, and no further mail of A SHALL be scheduled, also when neither of the two arrived; A SHALL stay unread for the bot's inbox action

#### Scenario: A takeover before the record

- **WHEN** another mailroom takes over after notices were picked for a chat and before their try was recorded
- **THEN** nothing SHALL count as a try, and the mailroom that holds the lease SHALL give those notices their wake as if none had been tried

#### Scenario: A takeover during a second possible delivery

- **WHEN** the retry of notice A, after a first possible delivery that went out, was recorded, and the mailroom loses the lease before its send ended
- **THEN** it SHALL count as A's second possible delivery with an uncertain outcome, and nothing more SHALL be sent for A on its own account

#### Scenario: One Copilot send for A's retry and B's first

- **WHEN** notice A got its first wake at minute 0 with no read, notice B comes at minute 5 in the round in which A's retry runs, and one `github session send` serves both
- **THEN** when it goes out, A SHALL get nothing more on its own account and B's retry SHALL come at minute 10; when it times out or the lease is lost during it, A SHALL get nothing more and B SHALL get its one more reminder at minute 10; when it definitely fails, B's wake SHALL be tried once more at minute 6, and A SHALL keep its count

#### Scenario: The count outlives a name that moves

- **WHEN** notice A had two possible deliveries to a chat, another chat takes the name, and the name comes back before A is read or expires
- **THEN** no third possible delivery of A SHALL go to the first chat

### Requirement: A first wake that definitely failed is tried once more

In Codex, GitHub Copilot and Antigravity, a first wake that definitely failed SHALL be tried once more one minute later: a `codex queue` or a `github session send` that definitely failed while its mailroom was still active, or in Antigravity a lookup failure or a definite failure of the send. The second try SHALL be sent as a first wake is, with the fixed line and the count of all the chat's unread notices, and only while one of the notices of the failed try is current for that chat and not yet announced there in another way, such as by a hint, by the hook after a tool call, or by the wake of a later notice. It SHALL check, as a first wake does, that the app runs, that the mailroom holds the lease, and which chat the routing picks; otherwise there SHALL be no second try. A new notice SHALL NOT wait for it: it wakes the chat at once, with a count that includes the earlier notices, and once that wake went out, the second try is no longer due. The second try SHALL end this series, whatever its outcome: no third try of the series SHALL follow. When it goes out, it SHALL be the first possible delivery of those notices (in Codex once its line spends a reminder, as "How the tries and reminders of a notice are counted" says), and in GitHub Copilot and Codex their retry follows, as "A wake that nobody read is retried once" says. When its outcome is uncertain, also when the mailroom stops, crashes or loses the lease during it, it SHALL be their first possible delivery with an uncertain outcome, and they SHALL get the one more reminder that "A wake whose outcome is uncertain gets one more reminder" gives. When it definitely fails too, it SHALL be logged in one line, and the notices SHALL wait as before for the hint: at the chat's next turn, or in GitHub Copilot at its next session start. Orca, whose mail has no hint to fall back on, SHALL instead try a mail that definitely failed each minute, as "An Orca mail that definitely failed is tried each minute" says. Claude Code runs no command of the app for a wake, so this requirement does not apply there: its chat keeps the hint at its next turn, as today. The one log line for each failure and the record of the due try are AI choices.

#### Scenario: A send that definitely failed

- **WHEN** `github session send` for a notice exits not 0 while its mailroom is active, and one minute later the notice is still current for that chat and not yet announced there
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

#### Scenario: A stop during the second try

- **WHEN** the mailroom recorded the second try and stops before or while it sends it
- **THEN** no further try of this series SHALL follow, and the try SHALL count as uncertain, as "The second try is cut off" says

### Requirement: A wake whose outcome is uncertain gets one more reminder

In GitHub Copilot, Codex, Antigravity and Orca, when the first possible delivery of a notice to a chat had an uncertain outcome, as "How the tries and reminders of a notice are counted" says, that try SHALL count as the notice's first reminder, because it may have reached the chat, and the notice SHALL get one more reminder, its second possible delivery. A takeover after the try was recorded SHALL count as uncertain too; one before that record leaves no try, as "How the tries and reminders of a notice are counted" says. When the uncertain try was already the notice's second possible delivery, nothing more SHALL follow.

- In Codex the second reminder SHALL come due at once, and SHALL be spent by whichever shows it first: the hook's tell after a tool call, the prompt hint at a prompt, or the start of a line of ours, such as the retry's line, which is queued 5 minutes after the uncertain wake, as "A Codex chat in a turn gets its reminder after a tool call" says. Once it is spent, nothing more SHALL show it on its own account.
- In GitHub Copilot it SHALL be sent as the retry, 5 minutes after the uncertain wake, while the notice is still unread; a read of other notices does not end it.
- In Antigravity it SHALL be one more plain send of the fixed line, with the count of all the chat's unread notices, 5 minutes after the uncertain wake, while one of its notices is current for that chat.
- In Orca it SHALL be one more mail of the same notice, 5 minutes after the uncertain mail, while that notice is current for that chat, sent although the claim of the first mail stays. Before a mail of a newer notice goes to that chat, that one more mail SHALL go first, at once; the 5 minutes are then only the latest moment for it. When it definitely fails, it SHALL be tried again each minute, with the newer mails for that chat behind it, as "An Orca mail that definitely failed is tried each minute" says; those failures are no possible delivery. For a job, the one more mail is not decided. Heyfleet cannot tell a first mail that arrived with its receipt lost from one that never went out, and main's rule in message-delivery "A job starts at once only when its sender is set to start at once" stands: the first reading of a job, its permission and its record agree, a mail that Orca did not confirm records nothing of the job, and a claim proves no read and no permission to start. What the one more mail of a job says, or whether a job gets one, SHALL go back to the maintainer before any code of step 6 (design decision 24).

Only Codex SHALL give the one more reminder at the next tool call (maintainer, 2026-12-28); GitHub Copilot, Antigravity and Orca SHALL give it 5 minutes after the uncertain wake, and Orca at once when a newer notice for that chat comes first (maintainer, 2026-12-28). The 5 minutes SHALL count from the end of the send when the mailroom saw it end, and otherwise from the moment the wake was recorded, before its send. It SHALL be recorded, sent once and checked again as "How the tries and reminders of a notice are counted" says, and only the read of that notice SHALL end it. Nothing more SHALL show the notice on its own account, so each notice SHALL still be shown at most twice in a chat on its own account; when the first did arrive, the chat sees it twice. Apart from this reminder the notice SHALL get no hint of its own; it SHALL stay unread for `inbox` and be counted by later hints. In Orca a mail that Orca took counts the notice as read, as "Orca plugin is Orca's mailroom" says; until then it stays unread for the bot's inbox action. A new notice SHALL NOT wait for this reminder, except in Orca, where a newer mail for that chat goes only after it. When both mails of an Orca notice have an uncertain outcome, the notice gets no further mail, also when neither arrived, and waits for the bot's inbox action. Heyfleet promises only the order in which it sends the mails for a chat, one after another; in which order Orca shows them when the result of the first one was lost is not yet seen, and the live check of step 5 looks at it.

In Claude Code, whose wake runs no command of the app, the uncertain case is a notice that a waiter claimed when no prompt and no tool call followed that claim in that session, for example because the app stopped the session right after it: the stopped session shows no hint for it, and at the chat's next session start, after the same check again, the waiter armed there SHALL wake the chat once more with the fixed hint for it, as its second reminder, and nothing more SHALL show it on its own account. For this the Claude Code plugin SHALL keep, per chat, a record of each notice that a waiter claimed and whether a prompt or a tool call followed in that session, with only ids and times and no notice text; an entry SHALL go when its notice is read, and after 7 days at the latest (maintainer, 2026-12-28).

#### Scenario: Copilot, a send that timed out

- **WHEN** `github session send` for notice A times out at minute 0, and no read of that chat follows
- **THEN** at minute 5 the mailroom SHALL send the fixed line once more, and A SHALL cause no wake after that

#### Scenario: Codex, a tool call after an uncertain queue

- **WHEN** `codex queue` for notice A was stopped while it ran, and a tool call of a running turn in that chat ends at minute 2
- **THEN** the hook SHALL show A after that tool call, spending its second reminder, and a retry's line queued for A SHALL be stopped at its start when nothing else is due then

#### Scenario: Codex, no tool call after an uncertain queue

- **WHEN** `codex queue` for notice A timed out at minute 0, no tool call of a running turn in that chat ends, no prompt comes, and A is not read
- **THEN** at minute 5 the retry's line SHALL be queued for A; whichever shows A first, its start, the prompt hint or the hook's tell, SHALL spend A's second reminder, and nothing more SHALL show A on its own account

#### Scenario: Codex, an uncertain queue, then the retry, then a tool call

- **WHEN** `codex queue` for notice A timed out at minute 0, no tool call ends until minute 5, the retry's line for A is queued at minute 5, and a tool call of the running turn ends a second later
- **THEN** the hook SHALL show A after that tool call, spending its second reminder, and the retry's line SHALL be stopped at its start when nothing else is due then

#### Scenario: Antigravity, a send that timed out

- **WHEN** `agentapi send-message` for notice A times out at minute 0, and A is still current for that chat at minute 5
- **THEN** the mailroom SHALL send the fixed line once more, with the count of all the chat's unread notices, and A SHALL cause no send after that

#### Scenario: Orca, a mail with no result

- **WHEN** the mail of notice A for the bot `kq` gives no result in 60 s at minute 0, and A is still current for that chat at minute 5
- **THEN** one more mail of A SHALL be sent to that chat, and no further possible delivery of A SHALL follow it

#### Scenario: Orca, A uncertain, then B

- **WHEN** the mail of notice A for a bot chat gives no result in 60 s, and notice B comes for that chat at minute 2
- **THEN** one more mail of A SHALL be sent at once, B's mail SHALL be sent only after that send has ended, and the timer of minute 5 SHALL send no further mail of A; when that one more mail is refused, it SHALL be tried each minute, with B behind it, as "An Orca mail that definitely failed is tried each minute" says



#### Scenario: A takeover during the send

- **WHEN** another mailroom takes over while the first wake or the first mail for notice A is in flight, and A is still current for that chat when its one more reminder is due, with no read that ends it
- **THEN** the old round SHALL write nothing more, and the mailroom that holds the lease when the one more reminder is due SHALL send it, once

#### Scenario: A takeover before the send

- **WHEN** another mailroom takes over after the first wake or the first mail for notice A was recorded and before its send started
- **THEN** it SHALL count as A's first possible delivery with an uncertain outcome, and A SHALL get its one more reminder, once, when it is due as above; a takeover before that record leaves no try, as "A takeover before the record" says

#### Scenario: Claude Code, a claim just before the session stopped

- **WHEN** the waiter of a Claude Code chat claimed a notice, the app stopped the session before any prompt or tool call followed, and the chat's next session starts while the notice is still current for that chat
- **THEN** the waiter armed at that session start SHALL wake the chat once with the fixed hint for it, and the notice SHALL get no further reminder on its own account

#### Scenario: The one more reminder has an uncertain outcome too

- **WHEN** the Orca mailroom stops during the one more mail of notice A, which was A's second possible delivery to that chat, and a mailroom runs again later
- **THEN** no further mail of A SHALL be scheduled

#### Scenario: A later try of a refused mail has an uncertain outcome

- **WHEN** Orca refused the first mail of notice A, and a later try of it gives no result in 60 s
- **THEN** that try SHALL count as A's first possible delivery, and A SHALL get one more mail 5 minutes later, or at once before a newer notice's mail, while it is still current for that chat

#### Scenario: The notice no longer qualifies

- **WHEN** the one more reminder of notice A is pending, and A expired, its sender is no longer a friend, or the routing now picks another chat for A
- **THEN** that reminder SHALL be dropped; another chat that the routing picks SHALL get A by its own first wake

#### Scenario: A read of another notice

- **WHEN** the one more reminder of notice A after an uncertain first wake is pending, in any of the four apps, and the chat reads another notice but not A
- **THEN** the reminder of A SHALL still come

#### Scenario: A read in the meantime

- **WHEN** the first wake of A had an uncertain outcome, and the chat that the routing picks reads A before its second reminder
- **THEN** there SHALL be no second reminder for A

### Requirement: An Orca mail that definitely failed is tried each minute

When an Orca mail definitely failed, by a confirmed refusal (a non-zero exit with a readable `ok: false` and an error code) or by a failure before anything was sent, the Orca mailroom SHALL try it again each minute, by the same way as the chat's other mails, until Orca takes it or the notice is no longer current for that chat, as "How the tries and reminders of a notice are counted" says: read, expired, from a sender that is no longer a friend, or routed to another chat (maintainer, 2026-12-28). This SHALL hold for the first mail of a notice and for its one more mail after an uncertain outcome. A definite failure showed the notice to nobody, so it SHALL count neither toward the two reminders of the notice nor as a possible delivery. Each try SHALL check, as a first mail does, that the mailroom holds the lease and which chat the routing picks, and SHALL be recorded before it is sent; whichever mailroom holds the lease when it is due SHALL go on with it, also after a stop, a crash or a takeover. Newer mails for that chat SHALL wait behind it, in the order that "One message at a time" gives, until it goes or is no longer due; mails for other chats SHALL NOT wait. One line SHALL be logged for the notice at its first definite failure in a run of the mailroom, and none at its later failures in that run; a restart MAY log it once more, so that no mark of it is kept (AI, after the fourth review). When Orca refused a mail for a named chat that a good list of the bot's chats no longer has, there SHALL be no further try to that chat: its name goes, and the notices still unread for that name follow the routing to the bot's Home Chat, in their order, as "A deleted Orca chat gives up its name" says. When a try has an uncertain outcome, it SHALL count as a possible delivery of the notice: when it is the first, the notice gets one more mail, as "A wake whose outcome is uncertain gets one more reminder" says; when it is the second, nothing more follows. While its tries go on, the notice SHALL stay unread for the bot's inbox action, and a read there SHALL end them.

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

- **WHEN** a try of notice A gives no result in 60 s, and A had no possible delivery to that chat before
- **THEN** it SHALL count as A's first possible delivery, and A SHALL get one more mail 5 minutes later, or at once before a newer notice's mail for that chat; a definite failure of that one more mail SHALL be tried each minute, and an uncertain outcome of it SHALL end A's mails

#### Scenario: A restart between tries

- **WHEN** the mailroom stops after a refused try of notice A, and another mailroom holds the lease a minute later
- **THEN** that mailroom SHALL go on trying A each minute, with at most one more log line for A, and newer mails for that chat SHALL still wait behind A

## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app (the ChatGPT desktop app: "the Codex app" and "the ChatGPT app" are the same app here) the Heyfleet tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present, including an unknown or empty one, other than the launch variables Orca's computer use hands to an app it starts: `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and in the standalone Codex command line where Codex lets it tell the difference. Starting the Codex app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. The Codex mailroom SHALL run in one Heyfleet process of the plugin in the background, which lives as long as the app's `codex app-server` that it belongs to, also when the app has no chat with the plugin loaded any more. A tool server of the plugin that is on SHALL start that process when none runs, before it may take the lease itself, and only such a tool server SHALL start it, so it SHALL never run inside Orca or in the standalone Codex command line. The process SHALL run only when the tool server that started it asked for it, and only for the app's own bundled `codex app-server`, which it SHALL check before it opens anything of Heyfleet; run in any other way, it SHALL do nothing. It SHALL end by itself, and release the lease, once that `codex app-server` has ended. For the process Heyfleet SHALL keep only a random token and a time in the app's store, deleted when the process ends; after a crash they stay until the next start replaces them. The process cannot write to the app's log itself: each line that this requirement or "A Codex chat that is not loaded is woken too" says is logged, for a wake or an opening that the background process handled, SHALL be written, with the same content, by the next Codex tool server that runs, to its own log, once. Until then Heyfleet SHALL keep, for each notice and chat that the line is about, only the kind of the outcome and its time in the app's store, deleted when the line is written, and without a line after 7 days. It SHALL NOT listen on the network and SHALL need no step of the user. At most one such process SHALL run for the identity, and through the lease at most one mailroom SHALL be active. The tool servers SHALL stay standbys for the mailroom under the lease: a tool server SHALL hold the lease only while no such process runs, and SHALL give it up when one runs again; when the mailroom's process stops, a running tool server SHALL take over within one minute. When a notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue`. The message SHALL start with `heyfleet:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued line of the plugin SHALL wait in a chat: while one waits and does not count as lost (see "A Codex chat that is not loaded is woken too"), no other SHALL be queued to that chat, and the waiting line SHALL count for later notices too, because the turn that it starts reads the whole inbox. Once the line has started a turn, none SHALL be queued again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queued line of ours that starts and spends no reminder SHALL be stopped by the plugin's prompt hook before the model runs, as "A Codex chat in a turn gets its reminder after a tool call" says; so is one that starts when its chat has no unread notice left. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, be tried once more one minute later, as "A first wake that definitely failed is tried once more" says, and leave the notice unread and eligible for the next-turn hint meanwhile and after a second failure. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the background process) — SHALL be logged in one line; when that queue was the notice's first possible delivery to that chat, the notice SHALL get one more reminder, by the hook after a tool call of a running turn, the prompt hint or a line of ours, and else by the retry's line 5 minutes later while the notice is still unread, as "A wake whose outcome is uncertain gets one more reminder" says, and when it was the second, nothing more; it SHALL get no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before the queue was recorded, right before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, the old round SHALL stop, and the mailroom that holds the lease SHALL give those notices their wake, as "How the tries and reminders of a notice are counted" says; on a takeover after that record, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat by that round, and those notices SHALL get one more reminder when that queue was their first possible delivery to that chat, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of their own, stay unread for that chat's `inbox`, and be counted by later hints.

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

- **WHEN** a notice arrives for name `kq` on Codex and queueing its first wake times out
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, by the hook after a tool call of a running turn, the prompt hint or a line of ours, and else by the retry 5 minutes later while it is still unread, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Queue outcome unknown on signal, output overflow or server close

- **WHEN** `codex queue` of a notice's first wake is terminated by any signal, exceeds the child output limit, or is stopped because the process that runs the mailroom stops (the app closed that tool server, or the background process ends)
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, by the hook after a tool call of a running turn, the prompt hint or a line of ours, and else by the retry 5 minutes later while it is still unread, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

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

- **WHEN** another mailroom takes over after the active Codex mailroom picked notices for a chat for their first wake, either before their queue was recorded or after it, while `codex queue` may be in flight
- **THEN** before the record nothing SHALL be sent and the mailroom that holds the lease SHALL give those notices their wake; after it the old round SHALL stop with no repeat, and those notices SHALL get one more reminder, by the hook after a tool call of a running turn, the prompt hint or a line of ours, and else by the retry 5 minutes later while they are still unread, and no other hint of their own; in both cases one line SHALL be logged, the old round SHALL write nothing more, and the notices SHALL stay unread for `inbox` and be counted by later hints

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

The Antigravity plugin SHALL work in chats of Google's Antigravity desktop app only. Its mailroom SHALL run while the app runs, whether or not a chat is open. The plugin SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) whenever any `ORCA_` environment variable is set (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `agy` command line. Starting the Antigravity desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. A notice SHALL reach an idle chat it is for by the path docs/design.md names, with no desktop notification. A lookup failure or a definite send failure SHALL be tried once more one minute later, as "A first wake that definitely failed is tried once more" says, and SHALL leave the notice unread and eligible for the next-turn hint meanwhile and after a second failure. When a wake send's outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the sidecar stops — or a mailroom takeover happens after the send was recorded, one line SHALL be logged; when that send was the notice's first possible delivery to that chat, it SHALL get one more reminder, one more plain send 5 minutes later while it is still current for that chat, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a takeover before the send was recorded, nothing SHALL be sent, and the mailroom that holds the lease SHALL give the notice its wake, as "How the tries and reminders of a notice are counted" says. To identify the calling chat and keep a woken chat from waiting for the owner, the plugin's PreToolUse ticket hook SHALL act only on `whoami`, `send` and `inbox` of this plugin's own server (exact lazy `ServerName` and `ToolName`, or exact eager tool names), answering `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules, per Google's docs), and SHALL print nothing for `friends`, other servers or near names. Setup SHALL tell the owner once about allowing `friends` only and how to take that back, and the install ask to the owner SHALL state that the plugin approves its own three tools.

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

- **WHEN** `agentapi send-message` times out, is terminated by any signal, exceeds the child output limit, or is stopped because the sidecar stops, or a takeover happens after the send was recorded
- **THEN** one line SHALL be logged, the notice SHALL get one more plain send 5 minutes later while it is still current for that chat, unless that send was already its second possible delivery, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Antigravity underneath starts with any `ORCA_` environment variable other than the computer-use launch variables set (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Antigravity plugin, and SHALL NOT start an Antigravity mailroom

#### Scenario: Command line

- **WHEN** the owner runs `agy` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off

### Requirement: Orca plugin is Orca's mailroom

The Orca plugin SHALL run the mailroom for the `orca` identity inside the Orca app. Orca bots on one computer talk to each other by Orca mail, not through this plugin. It SHALL deliver each notice for an Orca bot, from another harness or from Orca on another computer, through Orca's own mail, wrapped as in the inbox, to the chat the routing picks: for `home`, the bot's Home Chat; for a named chat, the Orca chat that name maps to in the plugin's local map, with `orca orchestration send --to bot:<id> --chat <chat id>`. That mail wakes an idle chat (tested 2026-12-19 for the Home Chat and a named chat). Orca's plugin host API has no way to deliver mail into a bot chat, and the plugin's worker has no sender of its own, so the worker SHALL send that mail from a background terminal it opens itself. The notice text SHALL reach that send only as a file, never on the command line. The notice SHALL count as read only when the send exits 0 and its result reads `ok: true` with a message id. Only a confirmed refusal (a non-zero exit with a readable `ok: false` and an error code), or a failure before anything was sent, SHALL release the claim and leave the notice unread, and SHALL be tried again each minute, with newer mails for that chat behind it, until it goes or is no longer due, as "An Orca mail that definitely failed is tried each minute" says, except for a named chat that was deleted; any other result, one that cannot be read, or no result in 60 s SHALL keep the claim, as docs/design.md says, and, when it was the notice's first possible delivery to that chat, SHALL get one more mail 5 minutes later at the latest, or at once before a mail of a newer notice for that chat, while the notice is still current for that chat (for a job, as "A wake whose outcome is uncertain gets one more reminder" says), as "How the tries and reminders of a notice are counted" and "A wake whose outcome is uncertain gets one more reminder" say. A mail of a newer notice for that chat SHALL wait behind an older notice that waits for a try there: behind a refused mail until its next try, a minute after the last one, goes or the notice is no longer due, and behind the one more mail after an uncertain outcome, which then goes at once, as those two requirements say. A refused mail SHALL NOT be tried sooner because a newer notice waits. The Orca plugin SHALL learn the calling Orca chat only as the identity requirement allows; where it cannot, the chat SHALL count as temporary. A worker of a bot SHALL count as a chat with no identity. An Orca bot's name SHALL be its folder name under `~/.orca/bots/`, and only a bot that Orca lists as a bot home, and whose folder name fits the rule for a name, SHALL count as an Orca bot. Every Orca bot SHALL hold `<bot>/home`, its Home Chat, without `whoami`; in another own chat of the bot, `whoami` SHALL name that chat's own bot and a chat name other than `home`, or be refused. Orca bots SHALL be able to send notices and to see their own address and friends. Orca's setup SHALL ask for the fallback as every setup does; a name that is no Orca bot goes to the fallback's Home Chat. Installing it SHALL need the owner's approval in Orca.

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
- **THEN** the notice SHALL stay unread, its claim for that chat SHALL stay, and, when that mail was its first possible delivery to that chat, 5 minutes later, or at once before a mail of a newer notice for that chat, while the notice is still current for that chat, one more mail of it SHALL be sent, and no further possible delivery after it; a refusal of that one more mail SHALL be tried each minute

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

When the Orca mailroom stops, it SHALL start no new delivery, SHALL end the one that is under way by closing its terminal, and SHALL wait for that round to end before it gives up the lease and closes its store. A result that is there already SHALL count as usual. Without one, the outcome SHALL be uncertain: the claim and the attempt stay, one line is logged, the notice stays unread for the bot's inbox action, and, when that send was the notice's first possible delivery to that chat, the mailroom that holds the lease sends one more mail of it while it is still current for that chat, 5 minutes later at the latest, or at once before a mail of a newer notice for that chat, as "A wake whose outcome is uncertain gets one more reminder" says. The mailroom SHALL wait at most 2 s for Orca to answer about that terminal, and nothing of the round SHALL be written after the lease is given up.

#### Scenario: Orca mailroom stops during a send

- **WHEN** the Orca mailroom stops while a notice for `kq` is being sent as Orca mail and no result is there
- **THEN** the send's terminal SHALL be closed, one line SHALL be logged, the claim SHALL stay, the notice SHALL stay unread, no other notice SHALL be sent, and only then SHALL the lease be free; when that send was its first possible delivery to that chat, the mailroom that holds the lease 5 minutes later SHALL send one more mail of it, once, while it is still current for that chat, or at once before a mail of a newer notice for that chat, and when it was its second, nothing more SHALL follow

#### Scenario: Orca dies during a send

- **WHEN** Orca or the plugin's worker dies while a notice is being sent, so that nothing reads from or writes to the mailroom any more
- **THEN** the mailroom SHALL end by itself with the lease free, the file with the notice's text removed, the claim kept and the notice unread

### Requirement: A stopped Claude Code home chat is reopened when the Mac is idle

The Orca plugin's worker SHALL, every 5 minutes while Orca runs and heyfleet is set up for Orca itself (a pass runs on the Node that this setup recorded), with no two passes at once, look for Claude Code desktop chats on this Mac that hold a name's `home` and whose listener has stopped: no live waiter is recorded and the chat's recorded Claude Code process is not alive, at two looks at least 60 s apart. A recorded waiter whose time ended more than a minute ago SHALL NOT count as live, also when its process number is in use. A chat with no process recorded SHALL count as unknown and be skipped. It SHALL reopen a chat only when, checked again right before the reopen with nothing in between, the Claude app is running (it SHALL never start it), Claude is not the front app, the Mac has had no keyboard or mouse input for at least 10 minutes, Claude's chat records lie under exactly one account folder, the system clock has not moved backwards and has not jumped more than 30 seconds since the attempt was recorded, the chat was not reopened or tried in the last hour (a clock that is set back makes this hour longer by as much), and the app's own record of it is the only match for its current ids, can be read, is not archived, and shows no turn cut short by the app quitting. A chat that fails a check while candidates are picked SHALL be skipped and the pass SHALL go on to the next; if a check fails during the last checks right before the reopen, the pass SHALL remove the attempt and end without trying another chat in that pass. It SHALL reopen at most one chat per pass, with the app's link `claude://code/continue?session=<the app's local id>` and nothing else: no prompt, no typing, no click. About 15 s after the reopen it SHALL put the screen back: hide Claude if it was hidden before, and bring back the app that was in front; if keyboard or mouse input came after the reopen, it SHALL leave the screen as it is. The reopen itself SHALL cost no model turn when the chat has no work due (whether one with work due, such as a schedule, runs a turn is not tested): the reopened chat's waiter SHALL be armed by a SessionStart hook on `resume` and SHALL wake it only as a waiter armed by Stop does, and once more for a notice that a waiter of the session before claimed with no prompt and no tool call after it, while that notice is still current for that chat, as "How the tries and reminders of a notice are counted" and "A wake whose outcome is uncertain gets one more reminder" say. A named chat, a chat with no identity, and a chat the owner archived or deleted SHALL never be reopened. docs/design.md, "Reopening a stopped Claude Code home chat when the Mac is idle", gives how each check is made.

#### Scenario: Stopped home chat, nobody at the Mac

- **WHEN** the app has stopped the session of the chat holding `kq/home`, its stopped process is recorded, Claude is running and hidden, Chrome is in front, and the Mac has had no keyboard or mouse input for 12 minutes
- **THEN** the worker SHALL open that chat's continue link once; the same chat SHALL start its process with no turn and listen again; and about 15 s later Claude SHALL be hidden and Chrome in front again

#### Scenario: A wake-on notice after the reopen

- **WHEN** a notice for `kq` is current for the chat holding `kq/home` and not yet announced in it, and that chat has been reopened as above
- **THEN** its SessionStart waiter SHALL claim it and wake the chat with the hint, as a waiter armed by Stop would

#### Scenario: Notice claimed before the stop

- **WHEN** the chat's waiter claimed a notice just before the app stopped the session, and the chat is then reopened
- **THEN** when no prompt and no tool call followed that claim in the stopped session, and the notice is still current for that chat, the reopened chat SHALL be woken once with the fixed hint for that notice, as its second reminder; otherwise it SHALL get no hint for it; in both cases the notice SHALL stay unread for its next inbox call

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

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the mailroom SHALL try to bring the wake into the running turn at its next step, as an urgent message of the user can, so that it starts no turn of its own afterwards, unless the user paused the queue or the turn was making its last model call, as message-delivery "A reminder for a chat in a turn comes at its next step" says. Each line of ours SHALL end with a short random tag, such as `(ref 7f3a2c)`, new for each line, which carries nothing of the notice (AI). The mailroom SHALL move or remove an item of the app's queue only when it has proof of two things: that its own send made that item, and that the move or the removal cannot touch an edit of the user. The proof that its send made the item SHALL be the id of the queued item that `github session send` gives in its answer. A list of the queue SHALL NOT count as that proof, because an item that the user queued with our line and its tag looks the same as ours, also when it is the only one left. The proof that no edit of the user is touched SHALL be that the app acts on that id only while the item still holds exactly the text that our send gave it: an edit gives the item another id, or the app refuses to move or remove an item whose text changed, as the live check of step 1 sees. Where the app gives one of the two proofs only in part, or not at all, the mailroom SHALL move and remove nothing: our line then stays in the queue and starts a turn once the running one ends and the queue is not paused, as message-delivery "A reminder for a chat in a turn comes at its next step" names. The tag SHALL be a check on top of the proof: right before each move and each removal the mailroom SHALL list the queue, and an item whose text is not exactly our line with its tag, or whose tag another item also holds, SHALL be neither moved nor removed. With both proofs, the mailroom SHALL move that one item, named by its id, into the running turn. When the app's answer does not confirm the move, the mailroom SHALL keep, for that chat, the id of that item and its line with the tag, and nothing else. After a later move in that chat that the app's answer confirms, the mailroom SHALL remove from that queue, each named by its id and under the same two proofs, every item whose id it kept for that chat: an older line of ours, which the line just moved makes needless, because that line counts every unread notice and `inbox` gives them all. It SHALL move first and remove after, and when the app's answer does not confirm the move, it SHALL remove nothing. A kept id SHALL go once its item is removed or no longer in the queue, and after 24 hours at the latest. It SHALL move or remove nothing else: a message that the user queued, and an item that the user changed, SHALL stay where they are. If the live check of step 1 finds that the app does not give both proofs, so that the move into the running turn that Copilot makes today could not be kept as it is, that SHALL go back to the maintainer before any code of step 1. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing in the app's queue: the wake SHALL count as sent, nothing more SHALL be moved or removed, and a line of ours that is still queued starts a turn once the running one ends and the queue is not paused. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, SHALL end with its tag, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and SHALL be tried once more one minute later, as "A first wake that definitely failed is tried once more" says; meanwhile, and after a second failure, the notice SHALL stay unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; when it was the notice's first possible delivery to that chat, the notice SHALL get one more reminder, the retry 5 minutes later while it is still unread, and when it was the second, nothing more; as "A wake whose outcome is uncertain gets one more reminder" says; it SHALL get no other hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, which is before the send was recorded, nothing SHALL be sent, one line SHALL be logged, the old round SHALL stop without writing, and the mailroom that holds the lease SHALL give those notices their wake, as "How the tries and reminders of a notice are counted" says; on a takeover after that record, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat by that round, and, when that send was their first possible delivery to that chat, those notices SHALL get one more reminder, as "A wake whose outcome is uncertain gets one more reminder" says, and no other hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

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
- **THEN** within one minute the fixed line SHALL be sent; when the app gives the two proofs that this requirement names, the tag is held by that item only and the app's answer confirms the move, it SHALL be moved from the queue into the running turn and no further turn SHALL start for it; otherwise it SHALL stay in the queue and start a turn after the running one; in both cases the user's message SHALL stay in the queue

#### Scenario: An older line of ours still waits

- **WHEN** a Copilot chat in a turn has in its queue an older line of ours, whose id the mailroom kept when its move was not confirmed, and a message of the user, and a new notice's line is sent and its move is confirmed
- **THEN** after that move, under both proofs and only while its tag is held by that item alone, the older line SHALL be removed by its id, and no turn SHALL start for it; without them it SHALL stay and start a turn of its own; the user's message SHALL stay in the queue

#### Scenario: The user's copy of our line

- **WHEN** the user queued a copy of a line of ours, its tag included, and a new line of ours is moved into the running turn
- **THEN** the user's item SHALL stay in the queue, and so SHALL our line with the same tag

#### Scenario: The send gives no id

- **WHEN** `github session send` ended well but its answer gave no id of the queued item, and one item in the queue holds exactly our line with its tag
- **THEN** the mailroom SHALL move and remove nothing, and our line SHALL start a turn after the running one

#### Scenario: A lone copy of the user

- **WHEN** the send gave no id of the queued item, the user queued a copy of our line with its tag, and our own item started or was removed before the mailroom listed the queue, so that the user's copy is the only item with that line and tag
- **THEN** the mailroom SHALL neither move nor remove the user's copy

#### Scenario: An edit across the last check

- **WHEN** the mailroom kept the id of an older line of ours, lists the queue and finds it unchanged, and the user edits that item before the removal runs
- **THEN** the user's edit SHALL stay: the removal SHALL be built only where the edit gives the item another id or the app refuses to remove an item whose text changed, and otherwise the mailroom SHALL remove nothing at all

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

- **WHEN** the send ended well, and then the app gives no id of the queued item, does not list the chat's queue, lists no item with exactly the fixed line and its tag, gives an answer that cannot be read, or does not answer in time, or moving the item fails
- **THEN** nothing more SHALL be sent, moved or removed, the wake SHALL count as sent, and the failed move SHALL NOT be logged

#### Scenario: Send fails

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` definitely fails (for example exits non-zero on an archived chat with "not found", or a spawn error) while this mailroom is still active
- **THEN** one line SHALL be logged, the wake SHALL be tried once more one minute later, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` of its first wake times out
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, the retry 5 minutes later while it is still unread, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` of a notice's first wake is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the notice SHALL get one more reminder, the retry 5 minutes later while it is still unread, and no other hint of its own, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home` with no earlier wake still outstanding for it, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat for their first wake, either before their send was recorded or after it, while `github session send` may be in flight
- **THEN** before the record nothing SHALL be sent and the mailroom that holds the lease SHALL give those notices their wake; after it the old round SHALL stop with no repeat, and those notices SHALL get one more reminder, the retry 5 minutes later while they are still unread, sent by the mailroom that holds the lease then, and no other hint of their own; in both cases one line SHALL be logged, the old round SHALL write nothing more, and the notices SHALL stay unread for `inbox` and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed and any `ORCA_` variable other than the computer-use launch variables present (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools, hooks print `{}`, no mailroom, nothing opened in the store)
