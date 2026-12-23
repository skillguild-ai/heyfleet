## RENAMED Requirements

- FROM: `### Requirement: Between harnesses only`
- TO: `### Requirement: Between harnesses, or between two computers`

## MODIFIED Requirements

### Requirement: Between harnesses, or between two computers

heyfleet SHALL carry notices between harnesses: one job can cross harnesses, for example where each harness runs a fleet of its own. Between two computers it SHALL carry them whatever the harness. Inside one harness on one computer, that harness's own mail SHALL be used (Orca mail in Orca): `send` answers "not friends yet" for a notice between two chats of one identity, because an identity cannot be its own friend.

#### Scenario: Two Orca bots

- **WHEN** an Orca bot has something to tell another Orca bot on the same computer
- **THEN** the skill SHALL tell it to use Orca mail, not heyfleet

### Requirement: One mailroom per identity

Each identity SHALL have at most one active mailroom at a time. The mailroom is a program, not an AI, and in the apps only it talks to Google; besides it, `setup`, `rotate` and `doctor` do, when the owner runs them. It pulls the identity's inbox and directory, checks each message, stores it, acknowledges it, hands it to the right chat, and publishes what the chats send and what the owner changes. In each harness it runs where docs/design.md says. A process that has lost the mailroom role SHALL stop pulling, committing and acknowledging. When the mailroom stops or loses its lease while an inbox or directory pull is waiting on Google, for an access token, or between retry attempts, it SHALL end that pull at once without reporting an error; any other error SHALL still be reported. A stop SHALL let a publish under way (a notice or a card) finish within the time the harness gives the process to stop. Where the mailroom runs in open chats' processes, another program of that identity (another open chat's process, for Copilot also the one in the Orca plugin) SHALL take over within one minute when the active one stops, and about one minute after it crashed.

#### Scenario: Two chats open

- **WHEN** two Claude Code chats of the same identity are open
- **THEN** only one SHALL pull from Google at a time

#### Scenario: Mailroom chat closed

- **WHEN** the chat whose process runs the mailroom is closed while another chat of that identity stays open
- **THEN** the other chat's process, or for Copilot the one in the Orca plugin, SHALL become the mailroom within one minute

#### Scenario: Paused mailroom wakes up late

- **WHEN** the active mailroom is paused, another process takes over, and the first one then resumes
- **THEN** the first SHALL NOT commit, acknowledge or pull anything more

#### Scenario: Config unreadable or identity settings changed

- **WHEN** `config.json` cannot be read or parsed, or changes `project`, `account`, `robot`, `person` or `machine` while a mailroom holds the lease
- **THEN** the mailroom SHALL stop pulling and publishing, release its lease, and stay in standby until `config.json` matches again or the process restarts; Copilot's mailroom in the Orca plugin ends when the settings changed, and is started again with the new ones

#### Scenario: Stop or lease loss while pulls are waiting

- **WHEN** the active mailroom stops or loses its lease while inbox and directory pulls are waiting on Google or for an access token
- **THEN** both pulls SHALL end at once without reporting an error, any other error SHALL still be reported, a message stored before SHALL stay stored, one not stored yet SHALL be left unacknowledged so that Google can deliver it again, and a stop SHALL let a notice or card publish under way finish within the time the harness gives the process to stop

### Requirement: Routing on the receiving side

The receiving mailroom SHALL pick the chat that a notice is for from the identities set up on that harness and machine: the chat holding the name and chat name the notice is for; if no chat name is given or nobody holds it, the chat holding the name's `home`; if nobody holds that either, the chat holding the `home` of that identity's fallback, the name setup records (`main` by default), with the original addressee shown. If no chat holds that either, the notice SHALL stay unread and the mailroom SHALL log one line when it stores it; it SHALL be delivered when a chat later takes that name or the fallback. A chat that is set up but closed still owns its notices. The pick SHALL be made again each time the notice is announced and each time it is read, so a chat that sets its identity later gets the notices still unread for it: that chat SHALL get its own hint and wake (an earlier attempt for another chat does not count for it), and the chat the notice was picked for before SHALL no longer read it. Counting, claiming, holding and releasing wakes SHALL be per receiving chat, not per name, in every harness. An Orca bot's Home Chat SHALL count as one receiving chat, whichever chat is the Home Chat at the time.

#### Scenario: Named chat

- **WHEN** a notice comes for `kb/review` and a chat holds `kb/review`
- **THEN** that chat SHALL be told, and the chat holding `kb/home` SHALL NOT

#### Scenario: No chat name, or a chat nobody holds

- **WHEN** a notice comes for `kb`, or for `kb/nobody`, and a chat holds `kb/home`
- **THEN** the chat holding `kb/home` SHALL be told

#### Scenario: Name nobody set up

- **WHEN** a notice comes for `kx` on a Codex identity whose fallback is `main`, no chat holds `kx/home`, and a chat holds `main/home`
- **THEN** the chat holding `main/home` SHALL be told, and its `inbox` SHALL show the notice with addressee `kx`

#### Scenario: A bot system's fallback

- **WHEN** a notice comes for `kx` on an identity whose fallback setup recorded as `desk`, no chat holds `kx/home`, and a chat holds `desk/home`
- **THEN** the chat holding `desk/home` SHALL be told, as for any other fallback

#### Scenario: Only a named chat set up

- **WHEN** chats hold `kb/review` and `main/home`, no chat holds `kb/home`, the fallback is `main`, and notices come for `kb/review` and for `kb`
- **THEN** the chat holding `kb/review` SHALL be told of the first, and the second SHALL go to the chat holding `main/home`

#### Scenario: Set up later

- **WHEN** a notice for `kx` went to the chat holding the fallback's `home` and is still unread, and a new chat then takes `kx/home`
- **THEN** the new chat SHALL be told and woken for it, though the fallback's chat was woken before, and the fallback's chat SHALL no longer read it

#### Scenario: Wakes per chat

- **WHEN** a queued Codex wake for `kb/review` is still outstanding, and a notice then comes for `kb`, whose `kb/home` chat is idle
- **THEN** the chat holding `kb/home` SHALL get its own wake, not held back by the one for `kb/review`

#### Scenario: No fallback chat either

- **WHEN** the fallback is `main`, a notice comes for `kx`, and no chat holds `kx/home` or `main/home`
- **THEN** no chat SHALL be told, the notice SHALL stay unread, and one line SHALL be logged

#### Scenario: Fallback chat set up later

- **WHEN** a notice for `kx` stayed unread because no chat held `kx/home` or `main/home`, and a chat then takes `main`
- **THEN** that chat SHALL be told of the notice, with addressee `kx`

### Requirement: Every notice wakes its chat

Every notice SHALL wake the chat it is for, as soon as that chat's harness can. There SHALL be no quiet notice, and `send` SHALL have no switch for one. Each plugin SHALL tell and wake the chat a notice is for in its harness's own way, as the wake table says. Several notices that wait for one chat SHALL come with one wake, except in Orca, where each comes as one mail. There SHALL be no relay agent and no resident relay chat in any harness. A chat that polls for other chats would be allowed only where a harness's chat cannot be woken from outside, and only after the owner says yes; there is none. No plugin SHALL show a desktop notification.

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

`send` SHALL accept `lifetime` (an integer from 1 to 604800 seconds, default 604800) and `retry` (the message id of an earlier send, which SHALL reuse the same message id). `send` SHALL return one of three outcomes: "published" when Google accepted the notice; "not sent" when refused before publishing because the sender is offline, not friends, the body is too long, no reply-to was given or it is malformed, two friends hold the receiver's address, `config.json` was changed or cannot be read, the lifetime is outside 1 to 604800 seconds, the notice has expired, or its receiver was removed as a friend after the notice was written; or "outcome unknown" when the connection broke after the request went out or no result came within 10 seconds, in which case the notice may still go out. Where the tool server started before setup, `send` answers "not set up" instead, as every tool does. "Published" SHALL mean only that Google accepted the notice. A notice whose end has passed SHALL NOT be published any more, on a `retry` or from the outbox. When a retry can never go out again (the notice has expired, or its receiver was removed after it was written), the answer SHALL NOT advise one, also when it is "outcome unknown" because an earlier attempt may have reached Google. A `retry` of a notice whose last attempt is finished and that can never go out again SHALL be answered at once with the earlier outcome and that reason, and SHALL queue nothing. A `retry` of a notice that its receiver has reported reading SHALL NOT send it again, and SHALL be answered as for a published notice. Whether a notice may still go SHALL be decided in the transaction that records the attempt, so that a removal comes either before the attempt and stops it, or after it. A "published" result SHALL also say how the receiver's harness is told, taken from the result texts in docs/design.md, which follow the wake table: what the harness tries now, for an idle chat and for one in a turn, and that the notice stays unread for the chat's next turn, next session start, or inbox (as that harness's row in docs/design.md says) if the chat cannot be woken. When the notice has expired by the time of the answer, this part SHALL instead say that it has expired and is no longer delivered. This part of the answer SHALL be the same with and without `fyi`. For a notice sent without `fyi`, a "published" answer SHALL also say in one line whether the sender is told when nobody reads it, as it stands at the time of the answer, also on a `retry`:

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

### Requirement: A chat is told by a fixed hint, as the wake table says

A notice SHALL reach a chat as unread mail. The harness SHALL tell only the chat the routing picks, and only with a fixed hint that starts with "heyfleet: N unread for <name>", never the notice text; what follows differs by app. A chat with no identity SHALL get no hint and no wake. Orca is the exception: a notice for an Orca bot goes as Orca mail carrying the wrapped notice to the chat the routing picks, and counts as read once Orca accepts it. Each notice SHALL be announced at most once per chat. It SHALL stay unread until the chat the routing picks reads it. The docs/design.md wake table is the contract. A busy chat SHALL finish its step first. Cards, hellos, accepts, rotates and reads SHALL never reach a chat.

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

- **WHEN** a notice arrives for a name whose GitHub Copilot desktop chat holds the routing's pick, while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no earlier wake is still outstanding for that chat, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** the mailroom SHALL attempt to send that chat one fixed `heyfleet:` line through the app's `github session send` to start a turn, never carrying the notice text; if no turn comes, the notice SHALL stay unread for that chat's next session start or inbox

#### Scenario: Chat with no identity

- **WHEN** a notice arrives for `kb`, and a chat with no identity is open and idle next to the chat holding `kb/home`
- **THEN** the chat with no identity SHALL get no hint and no wake, at once or at its next turn

#### Scenario: The wake did not work

- **WHEN** a wake for a notice definitely failed in Claude Code, Codex, Antigravity or GitHub Copilot, and the notice is still unread
- **THEN** the chat SHALL get the hint at its next turn, or in GitHub Copilot at its next session start; in Orca, which has no such hint, the notice SHALL wait for the bot's inbox action, or go to the bot's Home Chat when it was for a named chat that was deleted

#### Scenario: Two chats of one name

- **WHEN** chats holding `kb/home` and `kb/review` are open, and a notice comes for `kb`
- **THEN** only the chat holding `kb/home` SHALL be told
