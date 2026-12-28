## ADDED Requirements

### Requirement: A reminder for a chat in a turn comes at its next step

A reminder for a chat that is in a turn SHALL be handled at that chat's next step: after the action that runs now, and before the chat goes on. The running turn SHALL NOT be stopped for it. When the turn has no next step, the reminder SHALL start a new turn right when the running one ends. An idle chat SHALL be woken at once, as "Every notice wakes its chat" says. This SHALL be one rule in Claude Code, Codex, Orca, Antigravity and GitHub Copilot, each in its own way, as harness-plugins says: Copilot tries to move its line into the running turn where it can prove that the line is its own; Antigravity's line came in as a step of the running turn while the chat waited on a tool, under the user's setting Send Immediately; Codex and Claude Code add the reminder to the running turn with a hook after a tool call; Orca delivers the notice by its own way to steer a busy chat.

A new notice SHALL never be held back for the retry of an earlier wake. It SHALL get its own reminder by this rule at once, also in the 5 minutes after a first wake that no read followed. This replaces the join of a notice to that retry. In GitHub Copilot and Codex the retry 5 minutes after a first reminder that no read followed SHALL stay, and so SHALL the limit of two reminders per notice in a chat. Each notice SHALL keep its own retry, due 5 minutes after its own first reminder: a later notice, its wake or its retry SHALL never move that time, and a retry SHALL never be shared so that it comes later than any of its notices' own times. A retry MAY count other unread notices in its number. For a notice that had no reminder yet, such as one that came in the round in which the retry runs, a retry SHALL be its first reminder, and its own retry SHALL follow 5 minutes later: in Copilot one send then counts for each notice by its own count, as harness-plugins "How the tries and reminders of a notice are counted" says, and in Codex the start of any line of ours spends what is due at that moment, as harness-plugins "A Codex chat in a turn gets its reminder after a tool call" says. A retry SHALL never count as the second reminder of a notice that had no first. No retry SHALL wait for a line of ours that waits in a queue, which the user may have deleted.

A reminder SHALL wait behind the whole running turn only where the app gives no other way. These places are:

- in Claude Code and Codex, a step with no tool call, such as the answer at the end of a turn: no hook runs there, so the reminder comes after the turn, by the waiter armed at Stop (Claude Code), or by the queued line (Codex), which the app starts once the chat is idle and the line is first in its queue, up to about 10 seconds later; an item queued before it, such as a follow-up of the user, starts first;
- in Codex, a chat whose hooks did not run, for example because the user has not trusted them again after an update: its queued line starts after the turn;
- in Codex, a turn that the user stopped: the app does not start the queued line by itself; Codex's own test starts it again only by an explicit start; when it starts in the app is not yet seen;
- in Claude Code, a chat whose process the app stopped: it has no hook and no waiter, and waits for the reopener or the user, as harness-plugins says;
- in GitHub Copilot, a line that could not be moved into the running turn, or that the mailroom cannot prove is its own, as harness-plugins "Copilot plugin in the desktop app only" says: it waits for the end of the turn; a line sent while the turn makes its last model call: when the app does not take it before the turn ends, it goes to the queue and starts a turn after it (GitHub's documents; not yet seen); a queue that the user paused: the line waits until the user resumes it, also past the end of the turn;
- in Codex, a chat that the app has not loaded, a late case of its own that no running turn causes: its line cannot start until the chat is opened, and the opener opens it only while ChatGPT is not in front and nobody used the keyboard or the mouse for 5 seconds, with no time limit, as "A Codex chat that is not loaded is woken too" says; with ChatGPT in front, or constant typing, its reminder can come very late.

What Copilot does after the user stops a turn, what Antigravity does during a model call with no tool and under the user's setting "Queued Messages: Queue", and what Orca does with a chat in a turn, are not yet seen. Each SHALL be named here once it was seen. The setting Queue is checked only once that can be done without switching the user's setting; until then it stays named as not yet seen.

Nothing of this requirement SHALL change the order in which notices are read: `inbox` SHALL give them as "One message at a time" says, which is today by the time at which the sender made each notice, then by its id, one notice for each call. A reminder carries no notice text, so when it comes changes nothing of that order. In Orca the mails for a chat SHALL be sent one at a time, in that same order, so that Heyfleet never sends a newer notice to a chat while an older one waits for a try there: a mail that definitely failed is tried again each minute, and newer mails for that chat wait behind it until it goes or is no longer due; the one more mail after an uncertain outcome goes first, at once, before a newer one. A notice MAY so come twice, A, A, B, when the first A did arrive. A reminder MAY be handled before a message that the user queued in that chat.

#### Scenario: Copilot, a chat in a turn

- **WHEN** a notice arrives for a GitHub Copilot chat that is in a turn, the turn goes on with a tool, the queue is not paused, the app gives the proofs that harness-plugins "Copilot plugin in the desktop app only" names, and the user has a message of their own in that chat's queue
- **THEN** the line SHALL be moved into the running turn, the turn SHALL go on with it, no further turn SHALL start for it, and the user's message SHALL stay in the queue (seen 2026-12-22)

#### Scenario: Antigravity, a chat that waits on a tool

- **WHEN** a notice arrives for an Antigravity chat whose turn waits on a tool call
- **THEN** the line SHALL come in as a step when the tool step ends, before the next model call, and the chat SHALL answer it in that turn, with no second turn (seen 2026-12-19, with Send Immediately set; under the setting Queue not yet seen)

#### Scenario: Codex, a tool call in a running turn

- **WHEN** a notice is stored for a Codex chat that is in a turn, and a tool call ends after that, also the tool call that ran when the notice came
- **THEN** the reminder SHALL come into the running turn after that tool call, and the turn SHALL go on (not yet seen)

#### Scenario: Claude Code, a tool call in a running turn

- **WHEN** a notice is stored for a Claude Code chat that is in a turn, and a tool call ends after that, also the tool call that ran when the notice came
- **THEN** the reminder SHALL come into the running turn after that tool call, and the turn SHALL go on (not yet seen)

#### Scenario: Orca, a bot chat in a turn

- **WHEN** a notice arrives for an Orca bot chat that is in a turn
- **THEN** the notice SHALL come into the running turn at its next step, without stopping it (not yet seen)

#### Scenario: A turn with no next step

- **WHEN** a notice arrives for a Claude Code or Codex chat while it writes its last answer, with no further tool call
- **THEN** the reminder SHALL come after that turn: in Claude Code the waiter armed at Stop SHALL wake the chat; in Codex the queued line SHALL be first in the queue, unless something was queued before it, and the app is expected to start it about 10 seconds after the turn

#### Scenario: A notice 2 minutes after an unread first wake

- **WHEN** notice A woke a Copilot or Codex chat at minute 0, no read followed, notice B comes at minute 2 while the chat is in a turn, and the running tool ends a second later
- **THEN** B SHALL get its own reminder at that next step, and SHALL NOT wait for A's retry at minute 5; A's retry SHALL still come at minute 5 when no read followed

#### Scenario: Each notice keeps its own retry

- **WHEN** in a Copilot or Codex chat notice A gets its first reminder at minute 0, B at minute 2, and C comes at minute 5, in the round in which A's retry runs, so that C's first reminder comes at minute 5 (in Copilot by A's retry or C's own wake, in Codex by whichever shows it first: a line of ours, the hook or the prompt hint), and nobody reads
- **THEN** A's retry SHALL come at minute 5, B's at minute 7 and C's at minute 10, each counting the unread notices then; none of them SHALL come later because of another notice or of a line of ours that still waits or was deleted, and none of A, B and C SHALL be shown more than twice on its own account

#### Scenario: A reminder that comes earlier changes no order

- **WHEN** notices A and B wait for a chat in a turn, and a reminder that counts B comes into the turn before a line queued for A has started
- **THEN** `inbox` SHALL give A and B in the same order as it would with no reminder at all

#### Scenario: A turn that the user stopped in Codex

- **WHEN** a line of ours waits behind a Codex turn, its notice was not yet shown there, and the user stops that turn
- **THEN** the app does not start the line by itself (Codex's own test; not seen live), and the notice SHALL get its first reminder from the prompt hint of the next turn in that chat or, when that hint did not show it, from the hook after the first tool call of that turn

## MODIFIED Requirements

### Requirement: Every notice wakes its chat

Every notice SHALL wake the chat it is for, as soon as that chat's harness can. The exception is a notice whose wake may have arrived already, because its outcome was uncertain or the mailroom or the chat's session stopped after the notice was claimed: when that was its first possible delivery to that chat, it gets one more reminder in every app and no more, and when it was the second, nothing more, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says, and stays unread for `inbox`, as the wake table says. A first wake that definitely failed in Codex, Antigravity or GitHub Copilot is tried once more one minute later, as harness-plugins "A first wake that definitely failed is tried once more" says, and an Orca mail that definitely failed is tried again each minute until it goes or the notice is no longer due, as harness-plugins "An Orca mail that definitely failed is tried each minute" says. Claude Code runs no command of the app for a wake, so the try once more does not apply there; a notice that its waiter claimed with no prompt and no tool call after it in that session gets the hint once more at the chat's next session start, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says. There SHALL be no quiet notice, and `send` SHALL have no switch for one. Each plugin SHALL tell and wake the chat a notice is for in its harness's own way, as the wake table says. Several notices that wait for one chat SHALL come with one wake, except in Orca, where each comes as one mail. There SHALL be no relay agent and no resident relay chat in any harness. A chat that polls for other chats would be allowed only where a harness's chat cannot be woken from outside, and only after the owner says yes; there is none. No plugin SHALL show a desktop notification.

#### Scenario: Any harness

- **WHEN** a notice arrives for a chat of any harness
- **THEN** no desktop notification SHALL be shown, and no other chat SHALL relay it

#### Scenario: A notice for information wakes too

- **WHEN** a notice sent with `fyi: true` arrives for an idle chat of any harness
- **THEN** that chat SHALL be woken just as for any other notice

#### Scenario: A notice from before the update

- **WHEN** a notice that an older version stored as quiet is still unread, and its harness then runs this version
- **THEN** its chat SHALL be told of it once, as of any unread notice not yet announced there

#### Scenario: A mailroom from before the update still runs

- **WHEN** a tool server of this version queues a notice, and the mailroom that publishes it is still of version 0.2.x
- **THEN** the notice SHALL go out with the same meaning as from a mailroom of this version: something is expected, or for information

#### Scenario: A wake whose outcome is uncertain

- **WHEN** the first wake of a notice for a Copilot or Codex chat timed out, and the chat does not read that notice
- **THEN** the chat SHALL get one more reminder for it, and no more on its own account; so SHALL an Antigravity or Orca chat while the notice is still current for it

### Requirement: A chat is told by a fixed hint, as the wake table says

A notice SHALL reach a chat as unread mail. The harness SHALL tell only the chat the routing picks, and only with a fixed hint that starts with "heyfleet: N unread for <name>", never the notice text; what follows differs by app. A chat with no identity SHALL get no hint and no wake. Orca is the exception: a notice for an Orca bot goes as Orca mail carrying the wrapped notice to the chat the routing picks, and counts as read once Orca accepts it. Each notice SHALL be announced at most once per chat, and at most once more after a first wake whose outcome is uncertain, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says. In Codex a notice is announced when it is shown to the chat's AI, as harness-plugins "A Codex chat in a turn gets its reminder after a tool call" says: a line of ours that waits in the queue has announced nothing until it starts, and a line of ours that starts and spends no reminder is stopped before the model runs. It SHALL stay unread until the chat the routing picks reads it. The docs/design.md wake table is the contract. A busy chat SHALL finish its step first, and SHALL then get the reminder at its next step, as "A reminder for a chat in a turn comes at its next step" says. Cards, hellos, accepts, rotates and reads SHALL never reach a chat. An `end` SHALL reach only the chat that waits for it, as "The end of a job travels back" says. A report that the user started a job with a press (chat-views, "The choice in the chat that got a job") SHALL reach only the chat that got the job, and SHALL wake it as a notice does.

#### Scenario: Claude Code, idle

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick, is open and idle, its session lives, and a waiter is armed for it
- **THEN** the waiter SHALL claim the notice for that chat, and that chat SHALL get the hint without anyone typing

#### Scenario: Claude Code, no waiter

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick and is open, but no waiter is armed for it (the app stopped the session, or its hook timeout ran out while the chat stayed idle)
- **THEN** no turn SHALL start while no waiter is armed for it (a home chat may be reopened when the Mac is idle, as harness-plugins says), and the chat SHALL get the hint at the first prompt at which the notice is stored locally, current for that chat as harness-plugins "How the tries and reminders of a notice are counted" says, and not yet announced in that chat

#### Scenario: Claude Code, one hint per notice

- **WHEN** the waiter has woken a chat for a notice, and that chat then gets its own prompt and another prompt without the notice being read
- **THEN** that chat SHALL have got one hint for the notice in all

#### Scenario: Claude Code, session stops after the claim

- **WHEN** the waiter has claimed a notice for a chat and the session stops before the hint reaches that chat
- **THEN** the stopped session SHALL show no hint for the notice; when no prompt and no tool call followed the claim in that session, the chat SHALL be woken once more with the fixed hint for it at its next session start, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says, while it is still current for that chat; and the notice SHALL stay unread and show at the chat's next inbox call

#### Scenario: Codex, idle

- **WHEN** a notice arrives for a name whose Codex app chat is open, idle and holds the routing's pick
- **THEN** the mailroom SHALL queue one message to that chat to start a turn; the message SHALL carry only the fixed `heyfleet:` line with the unread count, never the notice text; if no turn comes, the notice SHALL stay unread for that chat's next turn or inbox

#### Scenario: Antigravity, idle

- **WHEN** a notice arrives for a name whose Antigravity desktop chat is open, idle and holds the routing's pick
- **THEN** the chat SHALL get only the fixed hint, never the text: at once where the wake table gives a wake path that works for that chat; if no wake path works, with no turn started, at its next turn; if lookup or the send fails definitely, by one more try one minute later, as harness-plugins "A first wake that definitely failed is tried once more" says, and when that fails too, at its next turn; after an uncertain first send or a mailroom takeover, that notice gets one more plain send 5 minutes later while it is still current for that chat, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says, and no hint of its own, stays unread for `inbox`, and is counted by later hints

#### Scenario: Copilot, idle

- **WHEN** a notice arrives for a name whose GitHub Copilot desktop chat holds the routing's pick, while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no earlier wake is still outstanding for that chat, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** the mailroom SHALL attempt to send that chat one fixed `heyfleet:` line through the app's `github session send` to start a turn, never carrying the notice text; if no turn comes, the notice SHALL stay unread for that chat's next session start or inbox

#### Scenario: Chat with no identity

- **WHEN** a notice arrives for `kq`, and a chat with no identity is open and idle next to the chat holding `kq/home`
- **THEN** the chat with no identity SHALL get no hint and no wake, at once or at its next turn

#### Scenario: The wake did not work

- **WHEN** a first wake for a notice definitely failed in Claude Code, Codex, Antigravity or GitHub Copilot, or an Orca mail of it definitely failed, and the notice is still current for that chat
- **THEN** in Codex, Antigravity and GitHub Copilot the wake SHALL first be tried once more one minute later, as harness-plugins "A first wake that definitely failed is tried once more" says, and when that fails too, and in Claude Code, the chat SHALL get the hint at its next turn, or in GitHub Copilot at its next session start; in Orca, which has no such hint, the mail SHALL be tried again each minute until it goes or the notice is no longer current for that chat, as harness-plugins "An Orca mail that definitely failed is tried each minute" says, the bot's inbox action can read it meanwhile, and a notice for a named chat that was deleted goes to the bot's Home Chat

#### Scenario: Two chats of one name

- **WHEN** chats holding `kq/home` and `kq/review` are open, and a notice comes for `kq`
- **THEN** only the chat holding `kq/home` SHALL be told

#### Scenario: Codex, a notice shown in the turn

- **WHEN** the hook of a Codex chat in a turn spent a notice's first reminder after a tool call, the chat read it or not, and the first line queued for it starts after the turn, less than 5 minutes later, with no other current notice whose first reminder is not spent
- **THEN** the prompt hook SHALL stop that line before the model runs, and the hook SHALL show that notice again only when its second reminder comes due, as harness-plugins "A Codex chat in a turn gets its reminder after a tool call" says

### Requirement: One message at a time

`inbox` SHALL give the oldest unread message; the others SHALL stay unread, and a line above the text SHALL say how many wait and to call `inbox` again. One text SHALL fit one answer, with no parts. Every answer SHALL stay under 10,240 bytes in UTF-8, the smallest limit found in an app, also in the worst case (a 7,500-byte text made only of the shortest lines that get `> `, with the longest addresses and account). Each message SHALL be announced in a chat at most once, as "A chat is told by a fixed hint, as the wake table says" says: a message that an answer left unread is not announced again because of that read, and the line above the text and the skill tell the chat to read on.

`inbox` with `id` SHALL give that message, also when it was read before and also after its lifetime, as long as the routing picks it for the calling chat and its sender is a friend. It SHALL NOT give a message that arrived unread and expired unread. Orca mail SHALL carry a text whole.

An answer with no message to give SHALL list the jobs that were read under the calling chat's name and have not ended, newest first, one line each: id, sender, when it was read, and whether it waits for the user. It SHALL list at most 5, all read in the last 7 days. When a message is given, a line above the text SHALL say how many such jobs there are besides it, if any.

#### Scenario: A text at the limit in English

- **WHEN** a chat reads a job of 7,500 letters
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: A text at the limit in Chinese

- **WHEN** a chat reads a job of 2,500 Chinese characters (7,500 bytes)
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: Worst-case quoted text

- **WHEN** a chat reads a 7,500-byte text made only of the shortest lines that get `> `, with the longest addresses and account
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: Three messages wait

- **WHEN** three messages are unread, and the chat calls `inbox` three times
- **THEN** each answer SHALL hold one of them, oldest first, the first SHALL say that two more wait, and a `read` SHALL be queued only for a message that was given

#### Scenario: One wake for several messages

- **WHEN** four messages arrive for an idle chat, and the chat reads only the first
- **THEN** the chat SHALL have been woken once, and the other three SHALL stay unread for its next call of `inbox`

#### Scenario: Reading a job again

- **WHEN** a chat that read a job calls `inbox` with its id
- **THEN** it SHALL get the job again, no second `read` SHALL be queued, and the record SHALL keep the first time of reading

#### Scenario: A new chat takes the name

- **WHEN** the chat that read a job is closed before the job ended, a new chat takes its name, and calls `inbox` with nothing unread
- **THEN** the answer SHALL list that job with its id, and `inbox` with that id SHALL give it

#### Scenario: Old open jobs

- **WHEN** seven jobs were read in the last 7 days and three before that, and none has ended
- **THEN** the list SHALL hold the newest five

#### Scenario: Another chat's message

- **WHEN** a chat calls `inbox` with the id of a message that the routing picks for another chat
- **THEN** the call SHALL be refused, and nothing of the message SHALL be shown

### Requirement: The sender learns what happens to a notice

`send` SHALL accept `lifetime` (an integer from 1 to 604800 seconds, default 604800) and `retry` (the message id of an earlier send, which SHALL reuse the same message id). `send` SHALL return one of three outcomes: "published" when Google accepted the notice; "not sent" when refused before publishing because the sender is offline or gets no Google token, Google refuses it, the two are not friends, the body is empty or too long, the receiver's address or `from` is not valid, no reply-to was given or it is malformed, `retry` names no earlier send, two friends hold the receiver's address, `config.json` was changed in a field that "Open apps stop when setup changes the address" names or cannot be read, the lifetime is outside 1 to 604800 seconds, the notice has expired, its receiver was removed as a friend after the notice was written (see "Remove a friend"), or the notice cannot be put into the form in which it travels; or "outcome unknown" when the connection broke after the request went out or no result came within 10 seconds, in which case the notice may still go out. Where the tool server started before setup, `send` answers "not set up" instead, as every tool does. "Published" SHALL mean only that Google accepted the notice. A notice whose end has passed SHALL NOT be published any more, on a `retry` or from the outbox. A notice that cannot be put into the form in which it travels, such as one that an older tool server queued with a character that this version does not send, SHALL be answered at the first try, with the reason and one line in the log of messages; when an earlier attempt for it may have reached Google, the answer SHALL stay "outcome unknown". Neither such a notice nor such a message of another kind SHALL hold up what waits behind it in the outbox. When a retry can never go out again (the notice has expired, or its receiver was removed after it was written), the answer SHALL NOT advise one, also when it is "outcome unknown" because an earlier attempt may have reached Google. A `retry` of a notice whose last attempt is finished and that can never go out again SHALL be answered at once with the earlier outcome and that reason, and SHALL queue nothing. A `retry` of a notice that its receiver has reported reading SHALL NOT send it again, and SHALL be answered as for a published notice. Whether a notice may still go SHALL be decided in the transaction that records the attempt, so that a removal comes either before the attempt and stops it, or after it. A "published" result SHALL also say how the receiver's harness is told, taken from the result texts in docs/design.md, which follow the wake table: what the harness tries now, for an idle chat and for one in a turn, and that the notice stays unread for the chat's next turn, next session start, or inbox (as that harness's row in docs/design.md says) if the chat cannot be woken. When the notice has expired by the time of the answer, this part SHALL instead say that it has expired and is no longer delivered. This part of the answer SHALL be the same with and without `fyi`. For a notice sent without `fyi`, a "published" answer SHALL also say in one line whether the sender is told when nobody reads it, as it stands at the time of the answer, also on a `retry`:

- that heyfleet tells a chat of this app if nobody reads it within 30 minutes (or before it expires, when it expires earlier). The chat named SHALL be the one that the routing picks now, so the fallback's when no chat holds the name; when it picks none, the line SHALL say that no chat here can be told now, and which names no chat holds;
- when the receiver has not reported reading a notice so far, that the sender is not told and that silence says nothing;
- when the receiver has reported reading a notice only after the first attempt for this one, that the sender is not told for that reason, and that silence says nothing;
- when the receiver has reported reading this notice, that it has;
- when heyfleet has already reported that nobody read it, that it has, and that no second report comes;
- when the notice is not listed any more (its receiver was removed since) or never was (an older version sent it), that the sender is not told and that silence says nothing.

For a notice sent with `fyi: true` it SHALL NOT have such a line. It SHALL NOT promise a turn, and SHALL NOT promise only a next-turn hint where that harness tries a wake.

#### Scenario: Send to Codex

- **WHEN** a Claude Code agent sends a notice to a name on Codex
- **THEN** `send` SHALL return "published; Codex tries to wake the receiving chat now; for a chat in a turn it tries to remind it after its next tool call, or else after that turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox", followed by the line on whether the sender is told when nobody reads it

#### Scenario: Send to Copilot

- **WHEN** a Claude Code agent sends a notice to a name on Copilot
- **THEN** `send` SHALL return "published; Copilot tries to wake the receiving chat now, also inside a running turn. If it cannot be woken, the notice stays unread for that chat's next session start or inbox", followed by the line on whether the sender is told when nobody reads it

#### Scenario: No result within 10 seconds and retry

- **WHEN** `send` receives no result from the mailroom within 10 seconds
- **THEN** `send` SHALL return "outcome unknown" with the message id (the notice may still go out), and calling `send` with `retry` set to that id SHALL reuse the same message id

#### Scenario: Lifetime outside allowed range

- **WHEN** an agent makes a fresh `send` with an integer `lifetime` below 1 second or above 604800 seconds, or with a `lifetime` that is not a whole number (directly or over MCP)
- **THEN** an out-of-range integer or a direct non-integer call SHALL return "not sent" stating that lifetime must be 1 to 604800 seconds, and a non-integer `lifetime` over MCP SHALL be refused before `send` runs with JSON-RPC error `-32602` stating `"invalid arguments: argument lifetime must be of type integer"`

#### Scenario: Retry after an unknown outcome stays unknown

- **WHEN** a notice had an attempt that may have reached Google with an unknown outcome, and a later publisher attempt on `retry` fails definitely (Google refuses, the sender is offline, or the friend was removed)
- **THEN** `send` SHALL still return "outcome unknown" with the same message id rather than "not sent"

#### Scenario: The receiver reports what it reads

- **WHEN** a notice without `fyi` goes out to a friend from which a `read` has come before
- **THEN** `send` SHALL say which chat of this app is told if nobody reads it within 30 minutes

#### Scenario: The receiver has reported nothing so far

- **WHEN** a notice without `fyi` goes out to a friend from which no `read` has come yet
- **THEN** `send` SHALL say that the sender is not told if nobody reads this one, and that silence says nothing

#### Scenario: A retry after the end of the notice

- **WHEN** Google refused a notice, its lifetime passes, and `send` is called with `retry` set to its id
- **THEN** nothing SHALL be published, and `send` SHALL return "not sent" and say that the notice has expired

#### Scenario: A retry that cannot work while no mailroom runs

- **WHEN** Google refused a notice, its lifetime passes or its receiver is removed, no mailroom runs, and `send` is called with `retry` set to its id
- **THEN** `send` SHALL return "not sent" with that reason at once, and SHALL queue nothing

#### Scenario: A retry of a notice that was read

- **WHEN** an attempt had an unknown outcome, the receiver's `read` for that notice comes, and `send` is called with `retry` set to its id
- **THEN** nothing SHALL be sent again, and `send` SHALL return "published" and say that the receiver has reported reading it

#### Scenario: A removal while the publisher waits for the store

- **WHEN** the friend is removed, or the notice's end passes, after the publisher sealed the notice and before it recorded the attempt
- **THEN** the notice SHALL NOT be published, and no attempt SHALL be recorded

#### Scenario: A notice that waited in the outbox past its end

- **WHEN** a notice waits in the outbox while no mailroom runs, and a mailroom starts after the notice's end
- **THEN** the mailroom SHALL NOT publish it

#### Scenario: Nobody holds the name to tell

- **WHEN** a temporary chat sends for `helper` with a `reply_to` in another app, no chat holds `helper/home`, and a chat holds the fallback's `home`
- **THEN** `send` SHALL name the fallback's chat, and that chat SHALL get the report

#### Scenario: No chat can be told

- **WHEN** a notice goes out, and no chat holds the name to tell, its `home` or the fallback's `home`
- **THEN** `send` SHALL say that no chat here can be told now, and SHALL name none as told

#### Scenario: The first `read` came after the first attempt

- **WHEN** the first attempt of a notice had an unknown outcome, then the first `read` ever comes from its receiver, and a `retry` publishes the notice
- **THEN** `send` SHALL say that the sender is not told because the first attempt was earlier than that `read`, and SHALL NOT say that the receiver has not reported reading so far

#### Scenario: Retry of a settled notice

- **WHEN** `send` is called with `retry` for a published notice that was read, or that heyfleet reported as not read
- **THEN** the answer SHALL say so in its one line

#### Scenario: A notice that cannot be encoded

- **WHEN** a tool server of version 0.4.0 has queued a notice whose text holds U+061C, a good notice waits behind it, and the mailroom of this version looks at the outbox
- **THEN** the first SHALL get "not sent" with the reason and one line in the log of messages, and the second SHALL go out in the same round

#### Scenario: Another message that cannot be encoded

- **WHEN** a friend request or the `read` of a notice that waits in the outbox cannot be encoded
- **THEN** it SHALL wait, with no line in the log of messages, and what is behind it SHALL go out

### Requirement: What it costs is small and said

Heyfleet SHALL use no cloud service other than Google Cloud Pub/Sub in the user's own project, and no server of its own. With the use that docs/design.md assumes for its estimate (ten apps on two computers, open day and night, 1,000 messages a day, all of them jobs of the longest text), the Pub/Sub bill SHALL stay at about 0.33 US dollars a month or less, and docs/design.md SHALL show how that number is reached. Each message SHALL wake its receiving chat once, which costs one turn of that chat's AI there, or none when the chat gets its reminder in a running turn, as "A reminder for a chat in a turn comes at its next step" says. These can each cost one more turn: in GitHub Copilot and Codex the retry of each notice that nobody read, now that each notice keeps its own; in GitHub Copilot a line of ours that could not be moved into the running turn, which starts a turn of its own after it; in GitHub Copilot, Codex, Antigravity and Orca the second try of a failed first wake and the one more reminder after a wake whose outcome is uncertain; and in Claude Code the one more hint at the next session start after a waiter's claim that no prompt or tool call followed, as harness-plugins "A wake whose outcome is uncertain gets one more reminder" says. A Codex line of ours that finds nothing due costs a start that is stopped before the model runs. The README and the skills SHALL say so.

#### Scenario: The estimate

- **WHEN** the estimate of docs/design.md is worked out again for this version
- **THEN** it SHALL come to about 0.33 US dollars a month or less, and the README SHALL give that number

#### Scenario: One wake for each message

- **WHEN** one job arrives for an idle chat
- **THEN** that chat SHALL be woken once for it

#### Scenario: A reminder in a running turn

- **WHEN** a notice arrives for a Copilot chat in a turn and its line is moved into that turn, or the hook of a Codex chat in a turn shows it there
- **THEN** no further turn SHALL start for it after that turn, unless its retry comes because no read followed
