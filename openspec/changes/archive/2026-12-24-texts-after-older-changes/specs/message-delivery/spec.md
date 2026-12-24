## MODIFIED Requirements

### Requirement: Between harnesses, or between two computers

heyfleet SHALL carry notices between harnesses: one job can cross harnesses, for example where each harness runs a fleet of its own. Between two computers it SHALL carry them whatever the harness. Inside one harness on one computer, that harness's own mail SHALL be used (Orca mail in Orca, which also reaches a bot on a computer paired in Orca): `send` answers "not friends yet" for a notice between two chats of one identity, because an identity cannot be its own friend.

#### Scenario: Two Orca bots

- **WHEN** an Orca bot has something to tell another Orca bot on the same computer
- **THEN** the skill SHALL tell it to use Orca mail, not heyfleet

### Requirement: One road, Google Pub/Sub

Every card, hello, accept, rotate, notice and read SHALL travel through Google Cloud Pub/Sub in the owner's project, also between two chats on one machine. There SHALL be no other road and no server or virtual machine of ours. `heyfleet connect` sends no message: it writes codes, keys and addresses into the stores of one computer.

#### Scenario: Two chats on one Mac

- **WHEN** a Claude Code chat sends a notice to a Codex chat on the same Mac
- **THEN** the notice SHALL be published to Pub/Sub and pulled from the Codex identity's inbox subscription

### Requirement: Every notice wakes its chat

Every notice SHALL wake the chat it is for, as soon as that chat's harness can. The exception is a notice whose wake may have arrived already, because its outcome was uncertain or the mailroom or the chat's session stopped after the notice was claimed: it gets no second wake and stays unread for `inbox`, as the wake table says. There SHALL be no quiet notice, and `send` SHALL have no switch for one. Each plugin SHALL tell and wake the chat a notice is for in its harness's own way, as the wake table says. Several notices that wait for one chat SHALL come with one wake, except in Orca, where each comes as one mail. There SHALL be no relay agent and no resident relay chat in any harness. A chat that polls for other chats would be allowed only where a harness's chat cannot be woken from outside, and only after the owner says yes; there is none. No plugin SHALL show a desktop notification.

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

#### Scenario: A notice that cannot be encoded

- **WHEN** a tool server of version 0.4.0 has queued a notice whose text holds U+061C, a good notice waits behind it, and the mailroom of this version looks at the outbox
- **THEN** the first SHALL get "not sent" with the reason and one line in the log of messages, and the second SHALL go out in the same round

#### Scenario: Another message that cannot be encoded

- **WHEN** a friend request or the `read` of a notice that waits in the outbox cannot be encoded
- **THEN** it SHALL wait, with no line in the log of messages, and what is behind it SHALL go out

### Requirement: A mailroom that fails says so once

In Claude Code, Codex and GitHub Copilot, the tool server that runs the mailroom SHALL write one line to its standard error for each new problem that the mailroom reports, and SHALL NOT write it again for each new try. A problem that has not come back for 10 minutes SHALL count as over, so that the next one is new. The line SHALL say what failed and name `heyfleet doctor` for that harness. It SHALL carry no token, no key, no account, no path of a folder and no text of a message: an error that can quote such a thing SHALL be named by its kind only. A `config.json` that cannot be read, is no valid JSON or holds topics that cannot be used SHALL get such a line too, once until it can be read again. The line for changed settings and the lines for a Google login that ran out stay as their own requirements say.

The mailroom of the Orca plugin, the one for Copilot in the Orca plugin and the one of the Antigravity plugin SHALL write such lines to their logs by the same rules, each with its own beginning; Orca's has a second one for a start that fails. There, the line for changed settings SHALL say to quit the app and open it again, except in the mailroom for Copilot, which ends without a line and is started again with the new settings. There, a damaged `config.json` counts as over by the same 10 minutes. When a mailroom in the Orca plugin ends at each start with the same line, because of a damaged settings file for example, Orca's log SHALL get that line once and not for each start. The Antigravity plugin SHALL also write such a line when it finds a set-up after its start and cannot start the mailroom with it.

In Codex, Orca, Antigravity and both mailrooms of GitHub Copilot, a round of waking chats that fails SHALL get a line by the same rules, and the line SHALL say that waking chats failed. The lines about a single wake that failed stay as they are.

In every app, a message of a pull that fails for a temporary reason SHALL be reported once for each new problem and not for each delivery, by the same 10 minutes and with the same words: with no token, key, account, path of a folder or text of a message. A message that is only left for the next pull because the time for its batch ran out is no problem and SHALL get no line. The report SHALL change nothing in what is stored or acknowledged, also when the report itself fails.

#### Scenario: Google refuses the pulls

- **WHEN** Google answers each pull of a running mailroom of any app with 403
- **THEN** its standard error or log SHALL get one line for each subscription that is refused, with the refusal and `heyfleet doctor`, however often the mailroom tries again

#### Scenario: The same problem on another day

- **WHEN** a problem was written, did not come back for more than 10 minutes, and then comes again
- **THEN** it SHALL be written again, once

#### Scenario: An error that quotes a notice

- **WHEN** the mailroom reports an error whose text holds a part of a notice
- **THEN** the line SHALL name the kind of the error and SHALL NOT hold that text

#### Scenario: Damaged config.json

- **WHEN** `config.json` is damaged while the mailroom runs, stays so for several tries, is repaired, and is damaged again
- **THEN** standard error SHALL get one line for each of the two times, and the mailroom SHALL run again after the repair

#### Scenario: Waking fails in every round

- **WHEN** each round of waking chats in Codex, Copilot, Orca or Antigravity fails for the same reason, such as a `store.db` that cannot be written
- **THEN** standard error or the log SHALL get one line that says that waking chats failed, with the reason and `heyfleet doctor`, however many rounds fail

#### Scenario: Google's public keys cannot be reached

- **WHEN** the mailroom of any app cannot fetch Google's public keys for hours, and Google delivers the same notices again and again
- **THEN** its log or standard error SHALL get one line that names the public keys (Google's certs), the notices SHALL stay unacknowledged, and once the keys can be fetched the notices SHALL be stored and acknowledged

#### Scenario: A batch that takes too long

- **WHEN** the time for a batch runs out before all of its messages are handled, and nothing failed
- **THEN** the rest SHALL be left for Google to deliver again, and no line SHALL be written

#### Scenario: Damaged identity while the mailroom runs

- **WHEN** `identity.json` is damaged while the mailroom of any app runs
- **THEN** its standard error or log SHALL get one line that names the file without its folder, and `heyfleet doctor`

#### Scenario: Changed settings in Orca or Antigravity

- **WHEN** setup changes the address while the mailroom of Orca or Antigravity runs
- **THEN** its log SHALL get one line that names what changed and says to quit that app and open it again, however often the mailroom looks

#### Scenario: The Orca mailroom ends at each start

- **WHEN** `config.json` or `identity.json` of Orca is damaged, and the plugin starts the mailroom again every few seconds
- **THEN** Orca's log SHALL get one line that names the file and `heyfleet doctor --harness orca`
