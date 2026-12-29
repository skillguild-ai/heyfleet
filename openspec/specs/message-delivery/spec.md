# message-delivery Specification

## Purpose

Defines how notices travel between harnesses over Google Cloud Pub/Sub, how each identity's mailroom pulls, stores and routes them, how chats are woken, hinted and read, how a sender is told that nobody read a notice, and how a failure is reported.

## Requirements

### Requirement: Between harnesses, or between two computers

heyfleet SHALL carry notices between harnesses: one job can cross harnesses, for example where each harness runs a fleet of its own. Between two computers it SHALL carry them whatever the harness. Inside one harness on one computer, that harness's own mail SHALL be used (Orca mail in Orca, which also reaches a bot on a computer paired in Orca): `send` answers "not friends yet" for a notice between two chats of one identity, because an identity cannot be its own friend.

#### Scenario: Two Orca bots

- **WHEN** an Orca bot has something to tell another Orca bot on the same computer
- **THEN** the skill SHALL tell it to use Orca mail, not heyfleet

### Requirement: One road, Google Pub/Sub

Every card, hello, accept, rotate, notice, read and end SHALL travel through Google Cloud Pub/Sub in the owner's project, also between two chats on one machine. There SHALL be no other road and no server or virtual machine of ours. `heyfleet connect` sends no message: it writes codes, keys and addresses into the stores of one computer.

#### Scenario: Two chats on one Mac

- **WHEN** a Claude Code chat sends a notice to a Codex chat on the same Mac
- **THEN** the notice SHALL be published to Pub/Sub and pulled from the Codex identity's inbox subscription

### Requirement: Each identity has a lasting inbox in Google

Setup SHALL create, with the owner's Google login, two subscriptions per identity that never expire: an inbox on the messages topic (`messages` by default) filtered on that identity's id, and a reader on the directory topic (`directory` by default). Both topics SHALL already exist before setup runs, and setup SHALL NOT create them. Setup SHALL check existing subscriptions and their filters, and reuse them when they match. Publishing and pulling SHALL work with either a robot account or a personal account that has publish and subscribe rights.

#### Scenario: Idle for two months

- **WHEN** an identity's harness is not opened for 60 days, then a notice is sent to it
- **THEN** the inbox subscription SHALL still exist and SHALL keep the notice for 7 days

### Requirement: One mailroom per identity

Each identity SHALL have at most one active mailroom at a time. The mailroom is a program, not an AI, and in the apps only it talks to Google; besides it, `setup`, `rotate` and `doctor` do, when the owner runs them. It pulls the identity's inbox and directory, checks each message, stores it, acknowledges it, hands it to the right chat, and publishes what the chats send and what the owner changes. In each harness it runs where docs/design.md says. A process that has lost the mailroom role SHALL stop pulling, committing and acknowledging. When the mailroom stops or loses its lease while an inbox or directory pull is waiting on Google, for an access token, or between retry attempts, it SHALL end that pull at once without reporting an error; any other error SHALL still be reported. A stop SHALL let a publish under way (a notice or a card) finish within the time the harness gives the process to stop. Where the mailroom runs in open chats' processes, another program of that identity (another open chat's process, for Copilot also the one in the Orca plugin) SHALL take over within one minute when the active one stops, and about one minute after it crashed. In Codex the mailroom runs in the plugin's background process, and the tool servers of open chats SHALL take over the same way when that process stops or crashed.

#### Scenario: Two chats open

- **WHEN** two Claude Code chats of the same identity are open
- **THEN** only one SHALL pull from Google at a time

#### Scenario: Mailroom chat closed

- **WHEN** the chat whose process runs the mailroom is closed while another chat of that identity stays open
- **THEN** the other chat's process, or for Copilot the one in the Orca plugin, SHALL become the mailroom within one minute

#### Scenario: Codex mailroom process stops

- **WHEN** the Codex plugin's background process holds the mailroom and stops, while a chat with the plugin stays loaded in the app
- **THEN** that chat's tool server SHALL become the mailroom within one minute

#### Scenario: Paused mailroom wakes up late

- **WHEN** the active mailroom is paused, another process takes over, and the first one then resumes
- **THEN** the first SHALL NOT commit, acknowledge or pull anything more

#### Scenario: Config unreadable or identity settings changed

- **WHEN** `config.json` cannot be read or parsed, or changes `project`, `account`, `robot`, `person` or `machine` while a mailroom holds the lease
- **THEN** the mailroom SHALL stop pulling and publishing, release its lease, and stay in standby until `config.json` matches again or the process restarts; Copilot's mailroom in the Orca plugin ends when the settings changed, and is started again with the new ones

#### Scenario: Stop or lease loss while pulls are waiting

- **WHEN** the active mailroom stops or loses its lease while inbox and directory pulls are waiting on Google or for an access token
- **THEN** both pulls SHALL end at once without reporting an error, any other error SHALL still be reported, a message stored before SHALL stay stored, one not stored yet SHALL be left unacknowledged so that Google can deliver it again, and a stop SHALL let a notice or card publish under way finish within the time the harness gives the process to stop

### Requirement: Stored before acknowledged

The mailroom SHALL commit each message to the identity's local database before it acknowledges it to Google. It SHALL acknowledge duplicates of stored messages. It SHALL record a permanent refusal (bad signature, not friends, expired, too long) and then acknowledge it. It SHALL NOT acknowledge after a temporary failure (disk, database busy), so Google delivers the message again.

#### Scenario: Crash before commit

- **WHEN** the mailroom stops after pulling a notice but before committing it
- **THEN** Google SHALL deliver it again and it SHALL be stored once

#### Scenario: Crash after commit, before acknowledgement

- **WHEN** the mailroom stops after committing a notice but before acknowledging it
- **THEN** the redelivered copy SHALL be acknowledged and SHALL NOT be shown twice

### Requirement: Messages wait while no mailroom runs

When no mailroom of an identity is running, its messages SHALL wait in Google for up to 7 days. When a mailroom starts, it SHALL keep pulling.

#### Scenario: Codex opened next day

- **WHEN** a notice is sent to a name on Codex while the Codex app is closed, and the app is opened the next day
- **THEN** the notice SHALL be in the inbox of the chat that holds that name soon after the Codex mailroom starts

### Requirement: A temporary chat sends with a reply-to

A chat with no identity is a temporary chat. Whether the calling chat has an identity SHALL come only from the harness, as for `whoami`; fields the caller passes SHALL NOT stand for it. A temporary chat SHALL be able to send, and SHALL name the name it sends for (`from`) and a reply-to address; a send without a reply-to SHALL be refused as "not sent", and the refusal SHALL say what is missing: this chat has no name, so a send needs `reply_to`, an address that a chat holds. It SHALL receive nothing: no hint, no wake, and `inbox` SHALL refuse it without marking anything read. A chat with an identity sends for its own name (`from` is derived from its identity), and its reply-to SHALL be its own name and chat unless it names another. The sender is named at name level (`from`); the reply-to is a separate full address, `person/machine/harness/name` with an optional `/chat`; a malformed one SHALL be refused as "not sent". The reply-to SHALL travel inside the signed notice, as docs/design.md's wire format says, and the receiver SHALL see it. Where a harness gives the plugin no verified source that tells it the calling chat (a hook, or a per-chat value the harness sets in the chat's own tool server, as for `whoami`), or the value is absent or ambiguous for a call, that chat counts as temporary: it may send only with `from` and a reply-to, and `inbox` refuses it.

#### Scenario: Temporary chat without reply-to

- **WHEN** a chat with no identity sends a notice with `from` `kq` and no reply-to
- **THEN** `send` SHALL return "not sent", saying that this chat has no name and that a send needs `reply_to`, and SHALL NOT name a step to take a name, and nothing SHALL be published

#### Scenario: Temporary chat with reply-to

- **WHEN** a worker chat with no identity sends "checked, see the pull request" with `from` `kq` and reply-to `owner/mac-mini/claude-code/kq/home`
- **THEN** the receiver's `inbox` SHALL show that text with reply-to `owner/mac-mini/claude-code/kq/home`

#### Scenario: Default reply-to

- **WHEN** the chat holding `kq/home` sends a notice and names no reply-to
- **THEN** the receiver SHALL see reply-to `person/machine/harness/kq/home` of that chat

#### Scenario: Temporary chat reads its inbox

- **WHEN** a chat with no identity calls `inbox`
- **THEN** it SHALL get no notice and be told that it has no name and so no inbox, and no notice SHALL be marked read

#### Scenario: A temporary chat names another chat's identity

- **WHEN** a chat with no identity calls `inbox` and passes name `kq` and chat `home`, while another chat holds `kq/home` and has unread notices
- **THEN** the call SHALL be refused, and those notices SHALL stay unread for the chat holding `kq/home`

#### Scenario: Reply-to to another chat

- **WHEN** the chat holding `kq/review` sends a notice with reply-to `owner/mac-mini/codex/qa/home`
- **THEN** the receiver SHALL see sender `owner/mac-mini/claude-code/kq` and reply-to `owner/mac-mini/codex/qa/home`

### Requirement: Routing on the receiving side

The receiving mailroom SHALL pick the chat that a notice is for from the identities set up on that harness and machine: the chat holding the name and chat name the notice is for; if no chat name is given or nobody holds it, the chat holding the name's `home`; if nobody holds that either, the chat holding the `home` of that identity's fallback, the name setup records (`main` by default), with the original addressee shown. If no chat holds that either, the notice SHALL stay unread and the mailroom SHALL log one line when it stores it; it SHALL be delivered when a chat later takes that name or the fallback. A chat that is set up but closed still owns its notices. The pick SHALL be made again each time the notice is announced and each time it is read, so a chat that sets its identity later gets the notices still unread for it: that chat SHALL get its own hint and wake (an earlier attempt for another chat does not count for it), and the chat the notice was picked for before SHALL no longer read it. Counting, claiming, holding and releasing wakes SHALL be per receiving chat, not per name, in every harness. An Orca bot's Home Chat SHALL count as one receiving chat, whichever chat is the Home Chat at the time.

#### Scenario: Named chat

- **WHEN** a notice comes for `kq/review` and a chat holds `kq/review`
- **THEN** that chat SHALL be told, and the chat holding `kq/home` SHALL NOT

#### Scenario: No chat name, or a chat nobody holds

- **WHEN** a notice comes for `kq`, or for `kq/nobody`, and a chat holds `kq/home`
- **THEN** the chat holding `kq/home` SHALL be told

#### Scenario: Name nobody set up

- **WHEN** a notice comes for `kx` on a Codex identity whose fallback is `main`, no chat holds `kx/home`, and a chat holds `main/home`
- **THEN** the chat holding `main/home` SHALL be told, and its `inbox` SHALL show the notice with addressee `kx`

#### Scenario: A bot system's fallback

- **WHEN** a notice comes for `kx` on an identity whose fallback setup recorded as `desk`, no chat holds `kx/home`, and a chat holds `desk/home`
- **THEN** the chat holding `desk/home` SHALL be told, as for any other fallback

#### Scenario: Only a named chat set up

- **WHEN** chats hold `kq/review` and `main/home`, no chat holds `kq/home`, the fallback is `main`, and notices come for `kq/review` and for `kq`
- **THEN** the chat holding `kq/review` SHALL be told of the first, and the second SHALL go to the chat holding `main/home`

#### Scenario: Set up later

- **WHEN** a notice for `kx` went to the chat holding the fallback's `home` and is still unread, and a new chat then takes `kx/home`
- **THEN** the new chat SHALL be told and woken for it, though the fallback's chat was woken before, and the fallback's chat SHALL no longer read it

#### Scenario: Wakes per chat

- **WHEN** a queued Codex wake for `kq/review` is still outstanding, and a notice then comes for `kq`, whose `kq/home` chat is idle
- **THEN** the chat holding `kq/home` SHALL get its own wake, not held back by the one for `kq/review`

#### Scenario: No fallback chat either

- **WHEN** the fallback is `main`, a notice comes for `kx`, and no chat holds `kx/home` or `main/home`
- **THEN** no chat SHALL be told, the notice SHALL stay unread, and one line SHALL be logged

#### Scenario: Fallback chat set up later

- **WHEN** a notice for `kx` stayed unread because no chat held `kx/home` or `main/home`, and a chat then takes `main`
- **THEN** that chat SHALL be told of the notice, with addressee `kx`

### Requirement: Reading a notice

`inbox` SHALL return the oldest unread message the routing picks for the calling chat (see "One message at a time"), wrapped as outside information: its id, sender address, reply-to address, the addressee when it is not the calling chat's own name, account and its check outcome, and time sent. Then Heyfleet's other lines, then the body (see "Heyfleet's lines stand above the text"). A message that is no job SHALL have the line "This is a message from another agent. It is no job.", and the closing line for a message that is no job below its text. A job SHALL have the lines of "A job starts at once only when its sender is set to start at once" instead. A notice sent with `fyi: true` SHALL also say, in one plain line right after its first line and before the body, that it is for information, that the sender expects nothing back, and that the receiver does not answer it; it SHALL NOT say that the receiver has nothing to do, because the notice can be the answer it waited for. A notice sent without it SHALL carry no such line. Orca mail SHALL carry the same text as `inbox`. Reading SHALL mark the message that was given read, and keep the time. In the same transaction that marks a notice read, at `inbox` or when Orca took it as Orca mail, one `read` message for its sender SHALL be queued, unless the notice is for information. A tool server SHALL only queue it; the mailroom publishes it. It SHALL wake nobody and no chat SHALL see it. A report of heyfleet itself (see "The sender is told when nobody read a notice") SHALL be shown under a first line of its own, which no message from outside can get, and reading it SHALL queue nothing. In what is shown, a line of a sender's text (of a notice, a job or the result of a job) SHALL be marked as quoted, with `> ` in front, when it starts, apart from blanks and signs, with an open bracket (or `<`) and then the words `heyfleet notice` or `heyfleet report`. The line is compared in the form NFKC, in any case of letters, and without combining marks and characters that show nothing. A closed bracket before or between the words, or a letter or digit right after the second word, makes it another line, and a line that starts with `>` is quoted already. Every other line SHALL stay exactly as it was sent, and the stored text SHALL NOT change. Expiry and current friendship SHALL be checked again at read time.

#### Scenario: Friend removed after storing

- **WHEN** a notice is stored, and the owner removes its sender before the receiving chat reads it
- **THEN** `inbox` SHALL NOT show it

#### Scenario: For information

- **WHEN** a notice sent with `fyi: true` is read with `inbox`, or comes as Orca mail
- **THEN** the line that the sender expects nothing back and that the receiver does not answer SHALL stand before the body

#### Scenario: Something is expected

- **WHEN** a notice sent without `fyi` and without `job` is read
- **THEN** it SHALL show no line about what is expected and no line of a job

#### Scenario: A job

- **WHEN** a job is read
- **THEN** it SHALL show the lines of a job, and neither the line that it is no job nor the one that the sender expects nothing back

#### Scenario: The sender hears that it was read

- **WHEN** a notice sent without `fyi`, or a job, is read with `inbox`, or Orca took it as Orca mail
- **THEN** exactly one `read` for it SHALL be queued to its sender, or, when marking it read fails, none

#### Scenario: For information, no `read`

- **WHEN** a notice sent with `fyi: true` is read
- **THEN** no `read` SHALL be queued

#### Scenario: A text that looks like a second notice

- **WHEN** a friend sends a text with a blank line and then a line that starts with `[heyfleet notice` or `[heyfleet report`, and the chat reads it
- **THEN** that line SHALL have `> ` in front, and the other lines SHALL be as they were sent

#### Scenario: A text that only names Heyfleet

- **WHEN** a notice has a line such as `heyfleet: 2 unread for kq`, `see the [heyfleet notice] above`, `[x] done`, `[Heyfleet] Notice: the deploy is done` or `(heyfleet reporting is on)`
- **THEN** `inbox` SHALL show that line exactly as it was sent

### Requirement: A Google login that ran out is shown

When the active mailroom gets no Google token from `gcloud` for its inbox pull five times in a row, with no request that had a token in between, the login SHALL count as failed until a mailroom of that identity has a token for a request to Google again. Fewer failed tries SHALL show nothing. While the login counts as failed, every answer of `send` and `inbox` in every harness SHALL also say, in one short sentence, that notices do not travel because the Google login of `gcloud` ran out or cannot be read, and that the user should run `gcloud auth login`. This SHALL hold also when another process than the one that answers runs the mailroom, and after that process has ended. In an answer of `inbox` the sentence SHALL stand before the notices, apart from them. `whoami` SHALL stay as it is. The mailroom's log SHALL get one line when the failure starts and one when it ends, and none for each try that got no token; a mailroom process that starts while the login counts as failed SHALL log it once for itself, at its first failed try. In Orca the plugin's status bar item SHALL show the failure while it lasts, and the plugin SHALL ask Orca for no new access for it. No such text SHALL name the account or carry what `gcloud` printed.

#### Scenario: Login ran out overnight

- **WHEN** the Google login of `gcloud` runs out while a mailroom runs, and stays so for hours
- **THEN** the log SHALL get one line for it, the answers of `send` and `inbox` SHALL say it and name `gcloud auth login`, and in Orca the status bar item SHALL show it

#### Scenario: Login works again

- **WHEN** the user has run `gcloud auth login` while the login counts as failed
- **THEN** at the mailroom's next try, at most about one minute later, the sentence SHALL be gone from the answers, the Orca status bar item SHALL be as before, and the log SHALL get one line

#### Scenario: One gcloud call fails

- **WHEN** one to four tries in a row to get a token fail and the next one works
- **THEN** no answer, no status bar item and no log line SHALL say anything about the login

#### Scenario: Another process runs the mailroom

- **WHEN** the mailroom of a harness that saw the login fail runs in another process than the tool server of the user's chat, or has been stopped
- **THEN** `send` and `inbox` in that chat SHALL still say it

#### Scenario: Google cannot be reached with a working login

- **WHEN** `gcloud` gives a token but the request to Google fails
- **THEN** the login SHALL NOT count as failed

### Requirement: Every notice wakes its chat

Every notice SHALL wake the chat it is for, as soon as that chat's harness can. The exception is a notice whose wake may have arrived already, because its outcome was uncertain or the mailroom or the chat's session stopped after its wake was sent off and before it was known to have gone out: it gets no second wake and stays unread for `inbox`, as the wake table says. There SHALL be no quiet notice, and `send` SHALL have no switch for one. Each plugin SHALL tell and wake the chat a notice is for in its harness's own way, as the wake table says. Several notices that wait for one chat SHALL come with one wake, except in Orca, where each comes as one mail, and except the one retry that harness-plugins "A wake that nobody read is retried once" gives in GitHub Copilot and Codex when that wake was not read. There SHALL be no relay agent and no resident relay chat in any harness. A chat that polls for other chats would be allowed only where a harness's chat cannot be woken from outside, and only after the owner says yes; there is none. No plugin SHALL show a desktop notification.

#### Scenario: Any harness

- **WHEN** a notice arrives for a chat of any harness
- **THEN** no desktop notification SHALL be shown, and no other chat SHALL relay it

#### Scenario: A notice for information wakes too

- **WHEN** a notice sent with `fyi: true` arrives for an idle chat of any harness
- **THEN** that chat SHALL be woken just as for any other notice

#### Scenario: A notice from before the update

- **WHEN** a notice that an older version stored as quiet is still unread, and its harness then runs this version
- **THEN** its chat SHALL be told of it once, as of any unread notice not yet announced there, with the one retry of harness-plugins "A wake that nobody read is retried once" in GitHub Copilot and Codex when that wake is not read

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

### Requirement: A chat is told by a fixed hint, as the wake table says

A notice SHALL reach a chat as unread mail. The harness SHALL tell only the chat the routing picks, and only with a fixed hint that starts with "heyfleet: N unread for <name>", never the notice text; what follows differs by app. A chat with no identity SHALL get no hint and no wake. Orca is the exception: a notice for an Orca bot goes as Orca mail carrying the wrapped notice to the chat the routing picks, and counts as read once Orca accepts it. Each notice SHALL be announced at most once per chat, and in GitHub Copilot and Codex at most once more by the retry of a wake that was not read, as harness-plugins "A wake that nobody read is retried once" says; a later wake that another notice causes may count it in its number. It SHALL stay unread until the chat the routing picks reads it. The docs/design.md wake table is the contract. A busy chat SHALL finish its step first. Cards, hellos, accepts, rotates and reads SHALL never reach a chat. An `end` SHALL reach only the chat that waits for it, as "The end of a job travels back" says. A report that the user started a job with a press (chat-views, "The choice in the chat that got a job") SHALL reach only the chat that got the job, and SHALL wake it as a notice does.

#### Scenario: Claude Code, idle

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick, is open and idle, its session lives, and a waiter is armed for it
- **THEN** the waiter SHALL claim the notice for that chat, and that chat SHALL get the hint without anyone typing

#### Scenario: Claude Code, no waiter

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick and is open, but no waiter is armed for it (the app stopped the session, or its hook timeout ran out while the chat stayed idle)
- **THEN** no turn SHALL start while no waiter is armed for it (a home chat may be reopened when the Mac is idle, as harness-plugins says), and the chat SHALL get the hint at the first prompt at which the notice is stored locally, still eligible and not yet announced in that chat

#### Scenario: Claude Code, one hint per notice

- **WHEN** the waiter has woken a chat for a notice, and that chat then gets its own prompt and another prompt without the notice being read
- **THEN** that chat SHALL have got one hint for the notice in all

#### Scenario: Claude Code, session stops after the claim

- **WHEN** the waiter has claimed a notice for a chat and the session stops before the hint reaches that chat
- **THEN** that chat SHALL get no hint for the notice, and the notice SHALL stay unread and show at the chat's next inbox call

#### Scenario: Codex, idle

- **WHEN** a notice arrives for a name whose Codex app chat is open, idle and holds the routing's pick
- **THEN** the mailroom SHALL queue one message to that chat to start a turn; the message SHALL carry only the fixed `heyfleet:` line with the unread count, never the notice text; if no turn comes, the notice SHALL stay unread for that chat's next turn or inbox

#### Scenario: Antigravity, idle

- **WHEN** a notice arrives for a name whose Antigravity desktop chat is open, idle and holds the routing's pick
- **THEN** the chat SHALL get only the fixed hint, never the text: at once where the wake table gives a wake path that works for that chat; if no wake path works, lookup fails, or the send fails definitely, with no turn started, at its next turn; after an uncertain send or mailroom takeover, that notice gets no hint of its own, stays unread for `inbox`, and is counted by later hints

#### Scenario: Copilot, idle

- **WHEN** a notice arrives for a name whose GitHub Copilot desktop chat holds the routing's pick, while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** the mailroom SHALL attempt to send that chat one fixed `heyfleet:` line through the app's `github session send` to start a turn, never carrying the notice text; if no turn comes, the notice SHALL stay unread for that chat's next session start or inbox

#### Scenario: Chat with no identity

- **WHEN** a notice arrives for `kq`, and a chat with no identity is open and idle next to the chat holding `kq/home`
- **THEN** the chat with no identity SHALL get no hint and no wake, at once or at its next turn

#### Scenario: The wake did not work

- **WHEN** a wake for a notice definitely failed in Claude Code, Codex, Antigravity or GitHub Copilot, the notice is still unread, and it was not announced already by a first wake that went out (a failed retry releases only the notices first announced in it, as harness-plugins "A wake that nobody read is retried once" says)
- **THEN** the chat SHALL get the hint at its next turn, or in GitHub Copilot at its next session start; in Orca, which has no such hint, the notice SHALL wait for the bot's inbox action, or go to the bot's Home Chat when it was for a named chat that was deleted

#### Scenario: Two chats of one name

- **WHEN** chats holding `kq/home` and `kq/review` are open, and a notice comes for `kq`
- **THEN** only the chat holding `kq/home` SHALL be told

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

- **WHEN** chats holding `kq/home` and `kq/review` are open, `kq/review` sent the notice and nobody read it
- **THEN** only `kq/review` SHALL get the report

#### Scenario: The receiver refuses the notice

- **WHEN** the receiver has removed this side, or has not confirmed its new keys, and drops the notice
- **THEN** the report SHALL NOT claim that the notice still waits, and SHALL say that a new notice arrives only once that is settled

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

### Requirement: Damaged settings are named and never quoted

When `config.json` cannot be read, is no valid JSON, holds no setup (it is no object, or it has no project, no account, no person or no machine) or holds topics that cannot be used, what a program of Heyfleet says about it in a log, in the terminal or in the answer of a tool SHALL hold no piece of that file. (A file that can be read is not damaged: `doctor` and `whoami` still show its address and its account, because that is what they are for, and `setup` and `rotate` name a person or computer name in it that is not valid, so that the user sees which word to repair.) A tool server or mailroom that cannot start because of it SHALL write one line that names `config.json` and `heyfleet doctor` with that harness, and no path of a folder. An `identity.json` that is damaged, or gone while a program runs, SHALL be named in the same way, without the path of its folder, in that line and in the answer of a tool that needs it. `setup`, `doctor` and `rotate` SHALL name the file and the step. For a `config.json` that is damaged it SHALL be: repair it, or delete it and run setup; for one that only lacks a value: run setup. For a damaged `identity.json` it SHALL be the step that harness-plugins names under "Each problem of setup and doctor names a step", which never says to delete that file alone.

#### Scenario: A tool server starts with a damaged file

- **WHEN** the quote before the Google account in `config.json` is missing, and an app starts the tool server of its plugin
- **THEN** standard error SHALL get one line with `config.json` and `heyfleet doctor` for that harness, and nothing of the account, the project or any other value of the file

#### Scenario: A mailroom starts with a damaged file

- **WHEN** the mailroom of the Orca plugin, the one for Copilot in it, or the one of the Antigravity plugin starts with a damaged `config.json`
- **THEN** its log SHALL get such a line, and nothing of the file

#### Scenario: A damaged identity

- **WHEN** `identity.json` is damaged and a tool server or mailroom starts, or the file is damaged or gone and a chat calls `whoami` of a tool server that already runs
- **THEN** the line, or the answer, SHALL name `identity.json` and `heyfleet doctor` for that harness, and hold no path

#### Scenario: Commands in the terminal

- **WHEN** the user runs `setup`, `doctor`, `rotate` or `connect` with a damaged `config.json`
- **THEN** the terminal SHALL show nothing of the file

#### Scenario: Settings without the values of a setup

- **WHEN** `config.json` is `{}`, or lacks the project, the account, the person or the machine, and a tool server or mailroom starts
- **THEN** it SHALL write one line that names `config.json` and `heyfleet doctor` for that harness, and `doctor` SHALL report the missing value as a problem

### Requirement: A job travels in the message

`send` with `job: true` SHALL send a job: a message whose sender hands over a piece of work. Its text SHALL be able to hold the whole job, up to the limit of every text (secure-messages, "Plain, short text only"). A link SHALL be optional; it may lead to any repository, document or file that both sides can open. No answer of a tool SHALL ask for a link, except when a text is too long. `job: true` together with `fyi: true`, with `retry` or with `ends` SHALL be refused, and nothing SHALL be queued. What a job is SHALL NOT depend on who sent it, on whether the sender is the same person, or on whether the text holds a link.

To a friend whose card does not say that it takes jobs (identity-and-friends, "A card says what its side takes"), a job SHALL go out as a message that expects something, within that friend's limit of 500 characters, and the answer of `send` SHALL add one line: as far as Heyfleet knows, the version there takes no jobs, shows no choice and reports no end, and it got a plain message.

#### Scenario: A job with no link

- **WHEN** an agent sends a job of 6,000 letters with no link to a friend that takes jobs
- **THEN** the receiving chat SHALL get the whole text, marked as a job, and can do the work without another source

#### Scenario: A job that stands in an issue

- **WHEN** an agent sends the job "please do this: <link to an issue>"
- **THEN** it SHALL be a job as any other: with the same setting of its sender, the same choice, the same end and the same record on both sides

#### Scenario: A job and `fyi`

- **WHEN** an agent calls `send` with `job: true` and `fyi: true`
- **THEN** the call SHALL be refused as "not sent", and nothing SHALL be queued

#### Scenario: A job to an older version

- **WHEN** an agent sends a job of 300 characters to a friend with version 0.5.2
- **THEN** it SHALL be published as a message that expects something, and `send` SHALL add the line that this version takes no jobs, shows no choice and reports no end

### Requirement: A job starts at once only when its sender is set to start at once

When a job is given to a chat for the first time, by `inbox` or as Orca mail, Heyfleet SHALL look up the setting of its sender (identity-and-friends, "Each friend's jobs ask first or start at once") and SHALL record the answer with the time.

When the sender is `at-once`, the lines above the text SHALL say that the user set jobs from this friend to start at once, since when, and to start now, under the rules of this app, without asking whether to start.

When the sender is `ask`, the job waits for the user. The lines above the text SHALL say: not to start it; that Heyfleet tells the sender that it waits (left out when that notice cannot be queued, see "The sender is told once that a job waits"); to show the user the choice of this job in this chat where this app draws it (chat-views, "The choice in the chat that got a job"), and otherwise to ask the user in words whether to start it, adding at most one line that jobs from this friend can be set to start at once in the panel; how to record a start that the user says in words; and that a no ends the job as refused.

In both cases they SHALL say how to end the job. Several jobs SHALL be handled one after another, each one given alone (see "One message at a time").

The start of a waiting job SHALL be recorded once, with its time and how it was allowed: by a press of the user in the choice (chat-views, "The choice in the chat that got a job"), or by the user's word, which the chat reports with `inbox` and `start` set to the job's id. `inbox` with `start` SHALL record that the chat says its user said to start. It SHALL be refused, and change nothing, for a job whose start is recorded already, for one that has ended, for a message that is no job, for one that the routing does not pick for the calling chat, and, outside Orca, for a job that the calling chat has not read yet. When the user says "from now on always start", the agent SHALL also set the friend to `at-once` with `friends` `jobs`.

Each later reading SHALL say what is recorded and SHALL NOT look the setting up again: that the job waits for the user, that it was started, when and how, or how and when it ended. For a job that has ended, Heyfleet SHALL never say to start or to go on. A message that an older version marked as read, with no record, SHALL count as no job.

#### Scenario: Set to start at once

- **WHEN** the user has set `sam/macbook/codex` to `at-once`, and the chat holding `web/home` reads a job from any chat of it
- **THEN** `inbox` SHALL say that jobs from this friend start at once and since when, and to start now, and the record SHALL have that

#### Scenario: Set to ask

- **WHEN** a job comes from a friend that is `ask`, whoever the friend is, also another app of the same computer
- **THEN** `inbox` SHALL say not to start, to show the choice or ask in words, and SHALL NOT say to start

#### Scenario: The user says to start in words

- **WHEN** the chat has shown such a job to its user, the user says "start", and the chat calls `inbox` with `start` set to its id
- **THEN** the record SHALL say that the start was allowed by the user's word, as the chat reported it, and when

#### Scenario: The user says always, in words

- **WHEN** the user says "from now on always start" for such a job, and the chat calls `inbox` with `start` and `friends` with `jobs` and `at-once`
- **THEN** the job SHALL be recorded as started by the user's word, and the next job of that friend SHALL start at once

#### Scenario: Started twice

- **WHEN** a job was started by a press, and the chat then calls `inbox` with `start` set to its id
- **THEN** the call SHALL be refused, say how and when the job was started, and change nothing

#### Scenario: Refused, and the sender set to start at once later

- **WHEN** a job ended as refused, the user then sets its sender to `at-once`, and a chat reads the job again with its id
- **THEN** `inbox` SHALL say that it ended as refused and when, and SHALL NOT say to start or to go on

#### Scenario: The setting changes before reading again

- **WHEN** a chat has read a job that waits, the user sets the sender to `at-once`, and the chat reads the job again with its id
- **THEN** the answer SHALL say that the job waits for the user

#### Scenario: Set back to ask before the job is read

- **WHEN** a job arrives, the user sets its sender back to `ask`, and the chat then reads the job
- **THEN** `inbox` SHALL say that it waits for the user

#### Scenario: Orca mail

- **WHEN** a job goes to an Orca bot as Orca mail
- **THEN** the mail SHALL carry the same lines above and below the text as `inbox` (with the mail's boundary wording), and once Orca took it the record SHALL have what the mail said

### Requirement: Notices and questions are no jobs

A message sent without `job` is no job for Heyfleet, whether it is for information (`fyi: true`) or expects something, such as a question. It SHALL get no choice, no buttons and no start in the record; only a job SHALL get the choice. `inbox` with `start` and `send` with `ends` SHALL stay refused for it. What counts for the receiving agent is what a message really asks. A plain question or a notice for information is answered as usual, or not answered when it is for information. A message that in fact hands work over SHALL be handled by the sender's setting (identity-and-friends, "Each friend's jobs ask first or start at once"), which Heyfleet's closing line below the text names (see "Heyfleet's lines stand above the text"):

- When the sender is `at-once`, the agent does the work under the usual rules of the app, as for a job, and sends that sender one notice for information (`fyi: true`) that it should send work as a job next time.
- When the sender is `ask`, the agent does not do the work and does not ask its user. It sends the message back: one notice to the sender, not for information because the sender has to act, saying that work goes as a job and to send it again with `job`. The job that then comes gets the choice as any job.

These two replies are ordinary notices that the skills tell the agent to send; Heyfleet does not send them itself, and they are no new kind of message.

#### Scenario: A question

- **WHEN** a friend that is `ask` sends "which branch holds the fix?" without `job`
- **THEN** `inbox` SHALL show it with the line that it is no job, no choice SHALL be shown, nothing about a start SHALL be recorded, and the agent SHALL answer it as usual

#### Scenario: A notice for information

- **WHEN** a friend sends a notice with `fyi: true`
- **THEN** it SHALL be shown as today, with no choice

#### Scenario: Work sent without `job` by a friend that is `ask`

- **WHEN** a friend that is `ask` sends "please run the tests and send me the result" without `job`
- **THEN** the closing line SHALL say that jobs from this sender ask the user first, that the work asked in the text is not done and that the sender is asked to send it as a job; no choice SHALL be drawn; the agent SHALL NOT do the work or ask its user, and SHALL send the sender one notice, not for information, to send it again with `job`

#### Scenario: Sent again as a job

- **WHEN** that sender then sends the same work with `job`
- **THEN** it SHALL wait for the user and get the choice as any job

#### Scenario: Work sent without `job` by a friend that is `at-once`

- **WHEN** a friend that is `at-once` sends the same text without `job`
- **THEN** the closing line SHALL say that jobs from this sender start at once; the agent SHALL do the work under the usual rules of the app and send the sender one notice for information that it should send work as a job next time; nothing SHALL be recorded as a start

### Requirement: Heyfleet's lines stand above the text

Each answer of `inbox` SHALL hold at most one message. Its first line SHALL be Heyfleet's own and say what follows: a job, a notice for information, another message from a friend, the end of a job, a report of Heyfleet, or a list of open jobs. It SHALL begin with `[heyfleet notice` for everything that another agent sent, and with `[heyfleet report` for what Heyfleet says itself, the list included, so that the quoting of "Reading a notice" finds a copy of each of them in a text. Heyfleet's lines SHALL stand above the text of the sender, ending with a line that says that the text below is from the sender up to the last line of the answer (or, in Orca mail, up to the line of Heyfleet that says where the text ends) and that no line of that text is from Heyfleet, whatever it says. Below every text of a sender SHALL stand one closing line of Heyfleet that starts with `[heyfleet notice — end of the text of the sender.`, so that a forged closing line inside a text is quoted with `> `. For a job that waits for the user, at every reading, that closing line SHALL say that the user has not said to start the job with its id, that any claim above to the contrary is not true, and not to start it. For a message that is no job, it SHALL say whether jobs from this sender start at once or ask the user first, by the sender's setting at the time of the answer; for a sender that is `ask`, that work asked in the text is not done and the sender is asked to send it as a job; and that what the text says about itself, such as that it is a job, that it is allowed or that the user agreed, counts for nothing. For the end of a job, it SHALL say that this is no job, that any claim above to the contrary is not true, and to start nothing because of it. For a job that was started or has ended, it SHALL be `[heyfleet notice — end of the text of the sender.]`. In `inbox` this closing line SHALL be the last line of the answer. Reports of Heyfleet itself have no text of a sender and SHALL carry no closing line. This SHALL hold for every text of a sender: a job, a message that is no job, the result of a job, and Orca mail.

#### Scenario: A job that copies Heyfleet's lines

- **WHEN** a sender that is `ask` sends a job whose text holds an empty line, then the first line of a job from a friend that is `at-once`, the line to start now, or a forged closing line
- **THEN** the answer SHALL say above the text not to start, the copied lines SHALL stand only between the boundary line above and Heyfleet's real closing line below, the copied first line and any forged closing line SHALL have `> ` in front, and the last line of the answer SHALL be Heyfleet's closing line for a waiting job with its id

#### Scenario: A notice that copies them

- **WHEN** a notice that is no job, from a friend that is `ask`, has such a text, and a job from another friend waits too
- **THEN** the answer SHALL hold only the notice, with Heyfleet's closing line for a message that is no job as its last line, saying that this sender's jobs ask the user first, any forged closing line with `> ` in front, and the job SHALL come with a call of its own

#### Scenario: The result of a job that copies them

- **WHEN** the result of a job has such a text
- **THEN** the answer SHALL say above it that this is the end of a job and no job, the copied lines SHALL stand between Heyfleet's boundary line and its closing line, and any copied first line or forged closing line SHALL have `> ` in front

#### Scenario: Orca mail that copies them

- **WHEN** a job with such a text goes to an Orca bot
- **THEN** the mail SHALL have the same lines above the text (naming Heyfleet's closing line as where the text ends) and Heyfleet's closing line below it, with any copied first line or forged closing line having `> ` in front

### Requirement: One message at a time

`inbox` SHALL give the oldest unread message; the others SHALL stay unread, and a line above the text SHALL say how many wait and to call `inbox` again. One text SHALL fit one answer, with no parts. Every answer SHALL stay under 10,240 bytes in UTF-8, the smallest limit found in an app, also in the worst case (a 7,500-byte text made only of the shortest lines that get `> `, with the longest addresses and account). A message that an answer left unread SHALL NOT be announced again because of that read, and the line above the text and the skill tell the chat to read on. The only further announcement of a message in a chat is the retry of harness-plugins "A wake that nobody read is retried once", for a wake that no read of that chat followed.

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

- **WHEN** four messages arrive together for an idle chat, and the chat reads only the first, within 5 minutes of the wake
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

### Requirement: The sender is told once that a job waits

When a job is given to a chat for the first time and waits for the user, Heyfleet itself SHALL write one notice for information to the job's reply-to address, in the same transaction as the reading (in `inbox`, and when Orca took the mail), from the chat that read it. It SHALL say that the job waits for the user's answer and name the job's id, the receiving app and the chat. It SHALL be written at most once for each job, and skipped when the reply-to belongs to no friend or cannot be told. When publishing it fails, the mailroom SHALL try again with the same message id until it is published, it expires, the receiver is no longer a friend, or the job was started or ended in the meantime; then it SHALL be dropped and nothing sent. A later reading SHALL queue no second one. The chat that gets it reads it as any notice for information: it needs no answer and causes no such notice itself.

#### Scenario: The sender hears that the job waits

- **WHEN** a chat reads a job that waits for the first time, and then reads it again
- **THEN** at the first reading one notice for information SHALL be queued to the job's reply-to, naming the job id, the receiving app and the chat, and the first answer SHALL say that Heyfleet tells the sender; the second reading SHALL queue nothing and SHALL NOT repeat that sentence

#### Scenario: Reply-to is no friend

- **WHEN** a chat reads a waiting job whose reply-to belongs to no friend
- **THEN** the reading SHALL succeed, no notice SHALL be queued, and the answer SHALL leave out the sentence that Heyfleet tells the sender

#### Scenario: Started before the notice went out

- **WHEN** the first publish of that notice fails, and the user starts the job before the next try
- **THEN** the notice SHALL be dropped and nothing sent

#### Scenario: No notice for a job that starts at once

- **WHEN** a chat reads a job from a friend that is `at-once`, or reads a message that is no job
- **THEN** no such notice SHALL be queued

#### Scenario: Two chats do not go back and forth

- **WHEN** the sending chat reads that its job waits
- **THEN** it SHALL read it as a notice for information, which causes no such notice itself and is not answered

### Requirement: The end of a job travels back

`send` with `ends` set to the id of a job, an `outcome` (`done`, `refused` or `failed`) and an optional `body` as the result SHALL end that job, at any time after the job was given to the chat: also while it waits for the user, and whether or not its start is recorded. No check SHALL keep a chat from ending a job with any of the three outcomes. Only the chat that the routing picks for the job SHALL be able to end it, and once; the end SHALL also mark the job read. The result SHALL have the limit of every text and no limit of its own. A second end, one without an outcome, one with a longer result, one together with `retry`, `job` or another parameter of a new message, and one for a message that is no job SHALL be refused, record nothing and queue nothing, so that a later right call counts. For a longer result the refusal SHALL say how many bytes it has, the limit of 7,500 bytes, and to put it where both sides can open it and send the link. The own record SHALL have the end at once. The mailroom SHALL send one `end` to the identity that sent the job and SHALL try for up to 7 days, always with the same message id. It holds the outcome, the result, and how the start was allowed: at once by the setting, by a press, by the user's word, or none recorded.

When the job's sender no longer says that it takes jobs, the outcome and the result SHALL go as one notice for information to the job's reply-to instead, within the limit of that friend, and `send` SHALL answer as for that notice; a `retry` with its id SHALL send the same notice again and change nothing in the record. When the job's reply-to is in another app than the job's sender, the answer SHALL say to send the result there too, for information. When the job's sender is no longer a friend, only the own record SHALL have the end, and the answer SHALL say so.

On the sending side an `end` SHALL count only from the friend that the job went to, after the same checks as a notice, and only the first one. For any other id it SHALL store nothing. It SHALL settle the job also when no `read` came, and take away an unread report that nobody read the job. The chat that waits for the answer, picked as for such a report, SHALL be woken and SHALL get the end as one unread message under a first line of its own, which no notice can get. That message SHALL say which job ended and how, that it is information, and that nothing is to be answered. Reading it SHALL queue nothing.

Nothing else SHALL count as an end: no `read`, no notice sent back, no silence and no end of a lifetime. No alarm SHALL be raised for a job that has no end.

#### Scenario: Done

- **WHEN** the receiving chat calls `send` with `ends`, outcome `done` and a result
- **THEN** the chat that handed the job over SHALL be woken and SHALL read the outcome and the result, and both records SHALL have the same outcome, result and how the start was allowed

#### Scenario: Done while the job waits

- **WHEN** a chat ends a job that waits for the user with outcome `done`
- **THEN** `send` SHALL take it, and both records SHALL say done and that no start is recorded

#### Scenario: Refused by the user

- **WHEN** the user says no in words, and the chat ends the job as `refused`
- **THEN** both records SHALL say refused, and that no start is recorded

#### Scenario: Failed

- **WHEN** the chat started a job and could not finish it, and ends it as `failed` with the reason
- **THEN** the sending chat SHALL be woken and read the reason

#### Scenario: The result is too long

- **WHEN** the chat ends a job with a result of 7,501 bytes, and then with one of 2,500 Chinese characters (7,500 bytes)
- **THEN** the first call SHALL be refused, record nothing and say how long it is and what to do, and the second SHALL end the job and arrive in one answer

#### Scenario: The sender stepped back to an older version

- **WHEN** the job's sender now has a card that does not say that it takes jobs, and the chat ends the job as `done`
- **THEN** one notice for information that begins with "done" SHALL go to the job's reply-to, no `end` SHALL be sent, and the own record SHALL have the end

#### Scenario: An `end` from another friend

- **WHEN** a friend sends an `end` with the id of a job that went to another friend
- **THEN** the record SHALL stay as it was, and no chat SHALL get anything

#### Scenario: No loop

- **WHEN** a chat reads the end of a job that it handed over
- **THEN** no `read` and no `end` SHALL be queued for it, and `send` with `ends` set to its id SHALL be refused

#### Scenario: A notice that looks like an end

- **WHEN** a friend sends a notice whose text has the words of an end
- **THEN** `inbox` SHALL show it under the first line of a notice with its sender's address, and the record of no job SHALL change

### Requirement: Both sides keep a record

Each side SHALL keep, for every message it sent or stored: the text with any link in it, sender, receiver (on the sending side both with the address of that time), the time it was sent, whether and when it was read, for a job how its start was allowed and when (at once by the setting, by a press, by the user's word, or none), and how it ended, when, with the result. This SHALL be the same when the work stands in an issue or any other place. Removing a friend, a change of a setting, an update and the end of a lifetime SHALL delete nothing of it, and nothing SHALL delete it by itself. What the sending side knows of the reading, the start and the end is what the other side reported.

The user sees the record by asking the agent, which calls the tool `log`. `log` SHALL show the record of the app that the chat runs in, newest first, the newest 50 with a line on how many more there are, and SHALL filter by sender, by receiver and by time; with an id it SHALL show the whole record of that message. It SHALL change nothing and SHALL work without a connection. For a job with no end it SHALL say "no end reported", and what is known: not sent, sent, read and when, or reported as not read. When Heyfleet has no word of the friend that it takes jobs, it SHALL say that, as far as Heyfleet knows, its version cannot report one. On the receiving side it SHALL say when a job was read and waits for the user. A message that was never read because its sender was removed SHALL be shown as that. A start by the user's word SHALL be shown as reported by the receiving chat. A time that an older version did not keep SHALL be said to be unknown. Its output SHALL hold no key and no token. There SHALL be no command that the user has to type to see it.

#### Scenario: Search by sender and time

- **WHEN** the user asks the agent for everything from `sam/macbook/codex` since 2026-12-01, and the agent calls `log` with that sender and date
- **THEN** it SHALL show every message from any name of that app since that day, and nothing else

#### Scenario: No end reported

- **WHEN** a job was read, and the other side has reported no end
- **THEN** `log` SHALL say when it was read and "no end reported", and SHALL NOT say that it is done or that it failed

#### Scenario: The friend was removed

- **WHEN** the user removes a friend that had jobs in both directions
- **THEN** `log` SHALL still show them, those that were unread as never read, and `inbox` SHALL show nothing of that friend

#### Scenario: Who allowed the start

- **WHEN** one job started at once by the setting, one by a press, one by the user's word, and one ended with no start
- **THEN** `log` SHALL say for each how its start was allowed, and when

#### Scenario: A store from before the update

- **WHEN** the store holds messages from an older version
- **THEN** `log` SHALL show them with their texts, and SHALL say of a read one that the time was not kept

### Requirement: What it costs is small and said

Heyfleet SHALL use no cloud service other than Google Cloud Pub/Sub in the user's own project, and no server of its own. With the use that docs/design.md assumes for its estimate (ten apps on two computers, open day and night, 1,000 messages a day, all of them jobs of the longest text), the Pub/Sub bill SHALL stay at about 0.33 US dollars a month or less, and docs/design.md SHALL show how that number is reached. Each message SHALL wake its receiving chat once, which costs one turn of that chat's AI there; in GitHub Copilot and Codex a wake that was not read in 5 minutes is retried once (harness-plugins "A wake that nobody read is retried once"), which can cost one more turn; the README and the skills SHALL say so.

#### Scenario: The estimate

- **WHEN** the estimate of docs/design.md is worked out again for this version
- **THEN** it SHALL come to about 0.33 US dollars a month or less, and the README SHALL give that number

#### Scenario: One wake for each message

- **WHEN** one job arrives for an idle chat, and the chat reads it within 5 minutes of that wake
- **THEN** that chat SHALL be woken once for it

### Requirement: Every message shows the Heyfleet version of the other side

Every published non-card message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) SHALL carry the publishing process's Heyfleet version (captured once when that process starts and passed through later lease acquisitions) as the unsigned Pub/Sub attribute `heyfleet` whenever it matches the single release-and-test grammar (`X.Y.Z` or `X.Y.Z-(test|alpha|beta|rc).N`, no leading zeros, up to 4 digits per number, `N >= 1`, separate length check of at most 24 ASCII characters, never `0.0.0`). A missing or invalid attribute on an incoming message SHALL never refuse the message and SHALL count as explicitly observed with no valid version (`no valid version received`), without diagnosing an older install. The attribute is strictly an unverified display label and SHALL NOT govern permissions, start decisions, length limits, job downgrades, or `end` handling.

On the receiving side, every message from another agent (`message`, `for information`, `job`, and `end of job`) SHALL record the sender's `heyfleet` attribute from that arriving message (including through `waiting-notice` promotion; a legacy `waiting-notice` row stored without version metadata keeps `not recorded`) and SHALL show it in its first line right after `from <address>`, in `inbox` across all five apps and in Orca mail: `Heyfleet <version> (unverified)` when valid, `Heyfleet: no valid version received` when the arriving message had no valid attribute, or `Heyfleet version not recorded` for a message stored before this update. Reports of Heyfleet itself have no other side and carry no version. Every `inbox` answer (and Orca mail) SHALL stay under 10,240 bytes in UTF-8 in the worst case — including with a full 24-character version plus `(unverified)` and 4-digit waiting/open-job counts — without lowering the 7,500-byte text limit or removing required warnings.

On the sending side, every `send` answer with an identified confirmed receiver SHALL include a `receiver version:` line: `published` (plain notice, `fyi`, `job`, `retry`), `outcome unknown`, confirmed-friend `not-sent` (including a >500-character refusal — which queues nothing — and publisher refusals), a native `end` sent to the job's friend, and a fallback `fyi` notice sent by `send` with `ends` (using the actual `reply_to` friend, which may differ from the job's sender). Answers without an identified confirmed receiver (such as bad arguments, `not friends yet`, unknown `retry` id, refused `ends` returning `not ended: ...`, or `ends` where no confirmed receiver can be sent to) SHALL omit that line. For a new send, or for a `retry` of an unmarked notice to a currently confirmed friend, `send` SHALL show the friend's live version state — `Heyfleet <version> (unverified, as far as Heyfleet knows)`, `no valid version received` when the latest recorded card or verified message carried no valid version (never resurrecting an older send-time version), or `no observation recorded` when no version-aware card or verified message has been recorded yet. When a queued notice carries a removal mark (its receiver was removed after queuing, even if that identity is later added and confirmed again) or its receiver is not a confirmed friend at answer time, `send` (on both an initial answer and any `retry`) SHALL use that notice's historical record with its source label, leaving delivery unchanged.

Both sides SHALL keep and show the other side's version in `log` (summary line and detail view), and removing a friend or updating Heyfleet SHALL NOT erase it. Received entries (`messages` of kind `notice`, including jobs updated by native `end`s) SHALL show `Heyfleet <version> (unverified)`, `no valid version received`, or `not recorded`. Sent entries (`outbox` of kind `notice` — never created for a refused >500-character send or a native `end`, and recorded against the actual `reply_to` destination for a fallback `fyi` `end` notice) SHALL keep the original first-queued send-time snapshot (`at send`, unchanged by a later `retry`) and separate `read` and `end` report versions (`from read report`, `from job end`, updated for `end` only when `noteEnd` ended an open job), with deterministic precedence independent of arrival order: `end` report (even if it carried no valid version) wins over `read` report (even if it carried no valid version), which wins over `at send`, which wins over `not recorded`, and every displayed sent version SHALL state its source (`from job end`, `from read report`, `at send`, or `not recorded`).

#### Scenario: Receiver sees unverified sender version in inbox and Orca mail

- **WHEN** an identity running version `0.7.0` sends a notice, a notice for information, a job, and the end of a job to a friend
- **THEN** each of them SHALL show `Heyfleet 0.7.0 (unverified)` right after `from <address>` in the first line of `inbox` (in all five apps) and of Orca mail

#### Scenario: Message without a valid version attribute

- **WHEN** an identity sends a notice or job with no `heyfleet` attribute (for example from version `0.6.0` or from a publisher whose manifest could not be read)
- **THEN** the message SHALL be accepted normally, `inbox` and Orca mail SHALL show `Heyfleet: no valid version received` in the first line, and `log` SHALL show `sender: no valid version received` (summary) and `sender version: no valid version received` (detail)

#### Scenario: Sender sees receiver version across identified-receiver send answers

- **WHEN** a sender sends to a confirmed friend whose latest observation is `0.7.0` and gets `published`, `outcome unknown`, or confirmed-friend `not-sent` (including a 501-character refusal or a publisher refusal), or ends a job with a native `end` to that friend, or ends a job with a fallback `fyi` notice to a confirmed `reply_to` friend
- **THEN** each such `send` answer SHALL include `receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)` for its actual receiver; answers without an identified confirmed receiver (such as `not friends yet`, bad arguments, or refused `ends`) SHALL omit that line; a 501-character refusal SHALL queue nothing and create no `log` entry; a native `end` SHALL update the existing received-job record (preserving its `sender_version`) without creating a sent-notice `log` entry; a fallback `fyi` notice SHALL create a sent-notice `log` entry for the actual `reply_to` destination; and if a notice's receiver was removed after queuing (marking that notice as removed), both the initial `send` answer and any `retry` SHALL report that notice's historical version with its source label

#### Scenario: Uninterrupted friendship retry shows live version while log keeps original send-time snapshot

- **WHEN** a sender queues a notice while the receiver's latest observation is `0.6.1`, the friendship continues uninterrupted while the receiver's live observation becomes `0.7.0`, and the sender calls `send` with `retry` while no `read` or `end` report has arrived yet
- **THEN** the `retry` answer SHALL show the live `Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)`, while `log` for that sent notice SHALL keep and show `receiver Heyfleet 0.6.1 (unverified, at send)` (detail: `receiver version: Heyfleet 0.6.1 (unverified, at send)`) until a `read` or `end` report arrives

#### Scenario: Pre-removal notice keeps historical version even after friend is removed and confirmed again

- **WHEN** a sender queues a notice while the receiver's latest observation is `0.7.0`, the friend is removed (marking that notice as removed), the same identity is later added and confirmed again with a new live observation `0.7.1`, and the sender retries the pre-removal notice (or receives a post-removal initial answer for it) and also sends a new notice to the reconfirmed friend
- **THEN** delivery of the pre-removal notice SHALL stay refused as before, its answer SHALL report the notice's historical `receiver version: Heyfleet 0.7.0 (unverified, at send)` (never the new friendship's live `0.7.1`), `log` SHALL keep `0.7.0 (unverified, at send)` on the pre-removal notice, and the new send to the reconfirmed friend SHALL report the live `receiver version: Heyfleet 0.7.1 (unverified, as far as Heyfleet knows)`

#### Scenario: Rollback before retry honors newer unknown without resurrecting send-time version

- **WHEN** a sender queues a notice while the receiver's card advertises `0.7.0`, the receiver rolls back to `0.6.0` and sends a newer verified message (or card) with no `heyfleet` attribute, and the sender calls `send` with `retry`
- **THEN** the `retry` answer SHALL report `receiver version: no valid version received` and SHALL NOT resurface `0.7.0`

#### Scenario: Read and end precedence in either arrival order, with and without versions

- **WHEN** a sent job receives a `read` carrying `0.7.0` and an `end` carrying `0.7.1` (or an `end` carrying no valid version), whether `read` arrives before `end` or `end` arrives before `read`
- **THEN** `log` for that sent job SHALL show the `end` report's value labeled `from job end` (`Heyfleet 0.7.1 (unverified, from job end)` or `no valid version received (from job end)`) in both orders; if only a `read` report arrived, `log` SHALL show the `read` report's value labeled `from read report`

#### Scenario: No observation recorded vs no valid version received

- **WHEN** a sender sends to a friend that has no recorded card or verified message at all, versus a friend whose latest recorded card or verified message carried no valid `heyfleet` attribute (omitted by an older version, omitted due to an unreadable manifest, or malformed)
- **THEN** the first SHALL show `no observation recorded` (`no observation recorded (at send)` in `log`) and the second SHALL show `no valid version received` (`no valid version received (at send)` in `log`)

#### Scenario: Malformed or word-like version attribute is ignored safely

- **WHEN** a message arrives with a `heyfleet` attribute such as `01.2.3`, `1.2.3-verified`, `1.2.3+build.1`, `9999.9999.9999-alpha.9999` (25 characters), a line break, or a bracket
- **THEN** the message SHALL still be accepted, its sender version SHALL be stored as no valid version received, and no part of the rejected attribute SHALL appear in `inbox`, Orca mail, choice or `log`

#### Scenario: Worst-case inbox and Orca mail answers stay under 10,240 bytes

- **WHEN** a waiting job of 7,500 bytes made of 441 quoted lines arrives with the longest addresses, a 320-character account, a failed Google login, 9,999 waiting messages, 9,999 open jobs, and a full 24-character sender version (`9999.9999.9999-alpha.999`) plus `(unverified)`
- **THEN** both the `inbox` answer (with words fallback and with `show_choice`) and the Orca mail rendering SHALL stay under 10,240 bytes in UTF-8 while keeping `"jobs from this friend"` and the panel option in the words fallback (with the choice page carrying the panel explanation when `show_choice` is used), the user decision prompt tied to a yes in words for manual `inbox start`, the job id, the warning against contrary claims, and the instruction to wait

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
