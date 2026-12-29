## ADDED Requirements

### Requirement: A reminder for a chat in a turn comes at its next step

A reminder for a chat that is in a turn SHALL come in at that chat's next step: after the action that runs now, and before the chat goes on. The running turn SHALL NOT be stopped for it. When the turn has no next step, the reminder SHALL start a new turn right when the running one ends. An idle chat SHALL be reminded at once, as "Every notice wakes its chat" says. This SHALL be one rule in Claude Code, Codex, Orca, Antigravity and GitHub Copilot, each in its own way, as harness-plugins says: Codex and Claude Code add the reminder to the running turn with a hook after a tool call; Orca delivers the notice by its own way to steer a busy chat, which is Orca mail, as today; GitHub Copilot moves its line into the running turn, as today; Antigravity's line came in as a step of the running turn while the chat waited on a tool, as today (maintainer, 2026-12-28).

A new notice SHALL get its reminder at once, also while an earlier notice of that chat waits for its retry. In GitHub Copilot and Codex, where the 5-minute retry exists today, a notice that is still unread 5 minutes after its first reminder SHALL get one more, by the retry; Claude Code, Antigravity and Orca SHALL keep no retry (maintainer, 2026-12-28; the scope: AI, as it reads the maintainer's point). The notices of a chat SHALL share one retry: it SHALL be due 5 minutes after the earliest first reminder among the chat's unread notices that still owe one; a new notice SHALL never move it later; when it comes, it SHALL count as the second reminder of every unread notice of the chat whose first reminder came before it; and the next first reminder after that SHALL set the next due time (maintainer, 2026-12-28; the due time: AI). Each notice SHALL get at most two reminders in a chat, and none after it is read. A chat SHALL never get a string of reminders. In Codex at most one line of ours SHALL wait in a chat's queue at a time, as "Codex plugin in the Codex app" says. A line that waits cannot change its text: it SHALL count for every unread notice of that chat, because the turn that it starts reads the whole inbox. While a line of ours waits, a new notice SHALL be covered by that line, and in a running turn told at the next step by the hook; no second line SHALL be queued, also when the retry comes due. In GitHub Copilot, Heyfleet SHALL read the app's answer to the move of our line into the running turn, and a line of ours SHALL count as waiting from its send until the check of the queue shows that our line is not in it, as in an idle chat where the send started a turn at once, or the move is confirmed, the chat reads its inbox, or the shared retry is due; while it waits, no new line SHALL be sent. The move itself SHALL stay as today, and nothing SHALL be kept for this beyond the rows of a wake (AI). A reminder that comes in a running turn SHALL count as that notice's reminder there, first or second, as harness-plugins says for each app. `announce-an-unread-wake-again` builds the reminder at once, the shared retry and the one waiting line; this change adds the reminder in a running turn.

A reminder SHALL wait behind the whole running turn only where the app gives no other way:

- in Claude Code and Codex, a step with no tool call, such as the answer at the end of a turn: no hook runs there, so the reminder comes after the turn, by the waiter armed at Stop (Claude Code) or by the queued line (Codex);
- in Codex, a chat whose hooks do not run, for example because the user has not trusted them again after an update, and a turn that the user stopped, after which the app does not start a queued line by itself (Codex's own test; not seen live);
- in Claude Code, a chat whose process the app stopped, which waits for the reopener or the user;
- in GitHub Copilot, a line that the app does not move into the running turn, as today;
- in Codex, a chat that the app has not loaded, which waits for the opener, as today.

In Antigravity, a line sent while the chat's model wrote an answer and called no tool did not stop that model call: it came in as a step when the call ended, before the next model call, and the same turn went on with it, also where the turn would have had no next step without it (seen 2026-12-28). A 30 s command that Antigravity moved to the background after 10 s (`WaitMsBeforeAsync` 10000) did not hold the line either: it came in after the model call that ran meanwhile, in the same way (seen 2026-12-28). In Orca, the notice goes as Orca mail, as today, and Orca takes it into the running turn: in a Claude bot chat, mail that came while a command ran came in when the command ended, before the next model call, and the same turn went on with it, in the Home Chat and in a named chat; mail that came while the model wrote its last answer and called no tool did not stop that model call, and started a new turn right when that turn ended (seen 2026-12-28 on Orca 1.4.326: with Heyfleet 0.8.0's own mail in the Home Chat, and with an Orca test mail of fixed text in the Home Chat and in a named chat).

Nothing of this requirement SHALL change the order of notices: `inbox` SHALL give them as "One message at a time" says, by the time at which the sender made each notice, then by its id, one notice for each call. A reminder carries no notice text, so when it comes changes nothing of that order. In Orca the mails for a chat SHALL go one at a time, in that same order, as today. A reminder MAY come before a message that the user queued in that chat.

In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it (maintainer, 2026-12-28). In GitHub Copilot, when the queue or the answer of the move cannot be read, a new notice's reminder can wait for that line or for the retry (AI).

#### Scenario: Copilot, a chat in a turn

- **WHEN** a notice arrives for a GitHub Copilot chat that is in a turn, and the turn goes on with a tool
- **THEN** the line SHALL be moved into the running turn, as today, and the turn SHALL go on with it (seen 2026-12-22)

#### Scenario: Antigravity, a chat that waits on a tool

- **WHEN** a notice arrives for an Antigravity chat whose turn waits on a tool call
- **THEN** the line SHALL come in as a step when the tool step ends, before the next model call, and the chat SHALL answer it in that turn (seen 2026-12-19, and again 2026-12-28 on Antigravity 2.43.1 with Heyfleet 0.8.0, with the user's setting Send Immediately)

#### Scenario: Antigravity, a model call with no tool

- **WHEN** a notice arrives for an Antigravity chat while its model writes an answer and calls no tool
- **THEN** the model call SHALL NOT be stopped, the line SHALL come in as a step when that call ends, before the next model call, in the same turn, and the turn SHALL go on (seen 2026-12-28 on Antigravity 2.43.1 with Heyfleet 0.8.0, with the user's setting Send Immediately; in that run the chat called `inbox` and answered in that turn)

#### Scenario: Codex, a tool call in a running turn

- **WHEN** a notice is stored for a Codex chat that is in a turn, and a tool call ends after that
- **THEN** the reminder SHALL come into the running turn after that tool call, and the turn SHALL go on (seen with a throwaway plugin on 2026-12-28: a probe text, not the fixed hint, came into the running turn as a developer message after a tool call, before the next model call; seen with the plugin's test build on 2026-12-29: the hook added the fixed hint as a developer message after the 30 s tool call, the model called `inbox` by itself in that turn, and the prompt hook stopped the queued line before the model ran)

#### Scenario: Claude Code, a tool call in a running turn

- **WHEN** a notice is stored for a Claude Code chat that is in a turn, and a tool call ends after that
- **THEN** the reminder SHALL come into the running turn after that tool call, and the turn SHALL go on (seen 2026-12-29 with a throwaway plugin: a waiter from the turn before claimed a notice stored during a 30 s command, and Claude Code took its wake into the same turn when the command ended; a hook's text came in the next model request after a tool call; the plugin's own hook, with no waiter alive, seen 2026-12-29 with the plugin's test build: its hint came in the next model request after a 30 s command in the first turn of a new chat)

#### Scenario: Orca, a bot chat in a turn

- **WHEN** a notice arrives for an Orca bot chat that is in a turn
- **THEN** the notice SHALL come into the running turn at its next step, without stopping it (seen 2026-12-28 on Orca 1.4.326 with Heyfleet 0.8.0, in a Claude bot chat, as Orca mail while a command ran)

#### Scenario: A turn with no next step

- **WHEN** a notice arrives for a Claude Code or Codex chat while it writes its last answer, with no further tool call
- **THEN** the reminder SHALL come right after that turn: in Claude Code by the waiter armed at Stop, in Codex by the queued line

#### Scenario: A new notice is not held for the retry

- **WHEN** notice A got its first reminder in a Copilot or Codex chat at minute 0, no read followed, and notice B comes at minute 2
- **THEN** B SHALL get its first reminder at once, and the chat's retry SHALL come at minute 5, as the second reminder of A and of B

#### Scenario: One retry for the chat, never late

- **WHEN** notices A, B, C and D get their first reminders in a Copilot or Codex chat at minutes 0, 4, 8 and 12, and nobody reads
- **THEN** the retry SHALL come at minute 5, for A and B, and at minute 13, for C and D; no notice SHALL get its second reminder later than 5 minutes after its first, and none SHALL get a third

#### Scenario: A new notice while a line waits

- **WHEN** a line of ours waits in a Codex chat's queue behind a running turn, and notice B comes for that chat
- **THEN** no second line SHALL be queued; the hook SHALL tell B at the next tool call, and when no tool call is left, the waiting line SHALL cover B when it starts, because its turn reads the whole inbox

#### Scenario: No string of reminders

- **WHEN** a line of ours waits in a Codex chat's queue, or a Copilot line of ours counts as waiting because its move was not confirmed, and ten more notices come for that chat
- **THEN** no second line SHALL be queued or sent, and the waiting line SHALL count for every unread notice of that chat

#### Scenario: An idle Copilot chat

- **WHEN** a Copilot line of ours starts a turn at once in an idle chat, so that the check of the queue does not find it there, nothing reads the inbox, and notice B comes at minute 2
- **THEN** that line SHALL no longer count as waiting, and B SHALL get its own line at once

#### Scenario: No retry in the other apps

- **WHEN** a notice for a Claude Code, Antigravity or Orca chat is still unread 5 minutes after its first reminder
- **THEN** it SHALL get no retry, and it SHALL stay unread for `inbox` and be counted by the next reminder of that chat

#### Scenario: Nothing after the read

- **WHEN** a chat reads a notice after its first reminder
- **THEN** that notice SHALL get no further reminder there

#### Scenario: A reminder that comes earlier changes no order

- **WHEN** notices A and B wait for a chat in a turn, and a reminder that counts B comes into the turn before a line queued for A has started
- **THEN** `inbox` SHALL give A and B in the same order as it would with no reminder at all

## MODIFIED Requirements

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
