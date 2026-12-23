## MODIFIED Requirements

### Requirement: The sender learns what happens to a notice

`send` SHALL accept `lifetime` (an integer from 1 to 604800 seconds, default 604800) and `retry` (the message id of an earlier send, which SHALL reuse the same message id). `send` SHALL return one of three outcomes: "published" when Google accepted the notice; "not sent" when refused before publishing because the sender is offline, not friends, the body is too long, no reply-to was given, the lifetime is outside 1 to 604800 seconds, the notice has expired, or its receiver was removed as a friend after the notice was written; or "outcome unknown" when the connection broke after the request went out or no result came within 10 seconds, in which case the notice may still go out. "Published" SHALL mean only that Google accepted the notice. A notice whose end has passed SHALL NOT be published any more, on a `retry` or from the outbox. When a retry can never go out again (the notice has expired, or its receiver was removed after it was written), the answer SHALL NOT advise one, also when it is "outcome unknown" because an earlier attempt may have reached Google. A `retry` of a notice whose last attempt is finished and that can never go out again SHALL be answered at once with the earlier outcome and that reason, and SHALL queue nothing. A `retry` of a notice that its receiver has reported reading SHALL NOT send it again, and SHALL be answered as for a published notice. Whether a notice may still go SHALL be decided in the transaction that records the attempt, so that a removal comes either before the attempt and stops it, or after it. A "published" result SHALL also say how the receiver's harness is told, taken from the result texts in docs/design.md, which follow the wake table: what the harness tries now, for an idle chat and for one in a turn, and that the notice stays unread for the chat's next turn, next session start, or inbox (as that harness's row in docs/design.md says) if the chat cannot be woken. When the notice has expired by the time of the answer, this part SHALL instead say that it has expired and is no longer delivered. This part of the answer SHALL be the same with and without `fyi`. For a notice sent without `fyi`, a "published" answer SHALL also say in one line whether the sender is told when nobody reads it, as it stands at the time of the answer, also on a `retry`:

- that heyfleet tells a chat of this app if nobody reads it within 30 minutes (or before it expires, when it expires earlier). The chat named SHALL be the one that the routing picks now, so the fallback's when no chat holds the name; when it picks none, the line SHALL say that no chat here can be told now, and which names no chat holds;
- when the receiver has not reported reading a notice so far, that the sender is not told and that silence says nothing;
- when the receiver has reported reading a notice only after the first attempt for this one, that the sender is not told for that reason, and that silence says nothing;
- when the receiver has reported reading this notice, that it has;
- when heyfleet has already reported that nobody read it, that it has, and that no second report comes;
- when the notice is not listed any more (its receiver was removed since) or never was (an older version sent it), that the sender is not told and that silence says nothing.

For a notice sent with `fyi: true` it SHALL NOT have such a line. It SHALL NOT promise a turn, and SHALL NOT promise only a next-turn hint where that harness tries a wake.

#### Scenario: Send to Codex

- **WHEN** a Claude Code agent sends a notice to a name on Codex
- **THEN** `send` SHALL return "published; Codex tries to wake the receiving chat now, or after its running turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox", followed by the line on whether the sender is told when nobody reads it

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

### Requirement: The sender is told when nobody read a notice

The mailroom SHALL tell the sending side once when a notice that expects something was not read in time. Each notice sent without `fyi` SHALL be listed in the transaction that queues it. Its time to be read SHALL start with the first attempt that may have reached Google, in the transaction that records that attempt, so that a crash or a mailroom takeover during the attempt loses nothing; when Google definitely refused every attempt so far, it SHALL count as not started. It SHALL start only when a `read` has come from that friend before that attempt; it SHALL end 30 minutes later, or when the notice expires if that is earlier. A retry SHALL NOT start it again. A notice that never went out, one sent with `fyi: true`, and one that went out before the first `read` of its receiver SHALL never be reported.

A `read` SHALL count only from a friend, after the same checks as a notice: pinned keys, both signatures, expiry, duplicates, one line in the log. It SHALL settle only a notice that went to that same friend; for any other id it SHALL settle nothing.

The mailroom SHALL report a notice only after an inbox pull that began after the notice's time was over and came back empty. An inbox pull that begins less than one ack deadline (60 seconds) after a pull or acknowledgement that failed, or after a message that was left for Google to deliver again, SHALL NOT count, because Google can still hold back a `read` that it handed out then. A pull that failed and was tried again within the same call SHALL count as a failed pull, also when the second try came back empty. After the start of a mailroom that time SHALL be longer by the longest time an inbox pull can stay open (45 seconds, so 105 seconds in all), because the mailroom before it can still have a pull open. Only a notice to somebody who is still a friend SHALL be reported.

The report SHALL be one unread message of heyfleet itself for the chat that waits for the answer: the chat that `reply_to` names when that address is in this app and a chat holds it, else the chat the usual routing picks for that address, or, when it is in another app, for the name that sent the notice. It SHALL wake that chat as a notice does. It SHALL say: which address, when the notice was sent, its first 60 characters, that it was not read as far as heyfleet knows, what can be the reason, and that nothing is to be answered. The reasons SHALL be two: the app there may be closed or its chat busy, and then the notice waits there until its end and sending it again does not help; or that side does not take this side's notices, for example because it removed this side or has not confirmed its new keys, and then the notice was dropped and a new one arrives only once that is settled. When its end has passed, the report SHALL give both reasons and say that the notice is no longer delivered. heyfleet cannot know which reason holds, so the report SHALL NOT state one of them as a fact, and SHALL NOT say that the notice is lost. The skills SHALL say the same about sending again. Its kind SHALL be one that no message from Google can have. Each notice SHALL be reported at most once. A report SHALL never be listed itself and SHALL never cause a `read`. When the `read` comes while the report is unread, the report SHALL go away.

#### Scenario: Nobody read it

- **WHEN** a notice went out to a friend that has reported reading before, 30 minutes have passed, and an inbox pull that began after that came back empty
- **THEN** the chat that waits for the answer SHALL get one report, and no second one later

#### Scenario: Read in time

- **WHEN** the `read` from that friend comes before the notice is reported
- **THEN** nothing SHALL be reported

#### Scenario: The sender's computer was away

- **WHEN** the sender's computer slept for hours after the notice went out, and the `read` waits at Google when it wakes
- **THEN** the mailroom SHALL take the `read` first and SHALL report nothing

#### Scenario: Pulls fail for a while

- **WHEN** the time to read has passed and every inbox pull fails
- **THEN** nothing SHALL be reported until pulls work again and an empty one counts

#### Scenario: A pull tried again comes back empty

- **WHEN** the time to read has passed, the connection breaks while Google answers an inbox pull with the `read`, and the second try of the same pull comes back empty
- **THEN** nothing SHALL be reported, and the `read` that Google delivers again after its ack deadline SHALL settle the notice

#### Scenario: The mailroom stops during the attempt

- **WHEN** a mailroom crashes or loses its lease after it recorded an attempt for a notice to a friend that reports reading, and before it recorded the outcome
- **THEN** the time to be read SHALL count from that attempt, `send` SHALL say that the sender is told, and the notice SHALL be reported when nobody reads it

#### Scenario: Takeover while the old mailroom still pulls

- **WHEN** a mailroom takes over, and Google hands the `read` to a pull that the mailroom before it still has open
- **THEN** no empty pull that begins less than 105 seconds after the start SHALL cause a report

#### Scenario: The receiver has an older version

- **WHEN** no `read` has ever come from a friend, and a notice to it stays without a sign for longer than 30 minutes
- **THEN** nothing SHALL be reported, and the first `read` that comes later SHALL NOT cause reports about notices that went out before it

#### Scenario: A `read` from another friend

- **WHEN** a friend sends a `read` with the id of a notice that went to another friend
- **THEN** that notice SHALL stay unsettled and SHALL be reported when its time comes

#### Scenario: The `read` comes after the report

- **WHEN** a notice was reported, the report is still unread, and then its `read` comes
- **THEN** the report SHALL NOT be shown any more

#### Scenario: A crafted notice

- **WHEN** a friend sends a notice whose body has the words of a report
- **THEN** `inbox` SHALL show it under the first line of a notice with its sender's address, never as a report

#### Scenario: Two chats of one name

- **WHEN** chats holding `kb/home` and `kb/review` are open, `kb/review` sent the notice and nobody read it
- **THEN** only `kb/review` SHALL get the report

#### Scenario: The receiver refuses the notice

- **WHEN** the receiver has removed this side, or has not confirmed its new keys, and drops the notice
- **THEN** the report SHALL NOT claim that the notice still waits, and SHALL say that a new notice arrives only once that is settled
