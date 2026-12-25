## MODIFIED Requirements

### Requirement: Each identity has a lasting inbox in Google

Setup SHALL create, with the owner's Google login, two subscriptions per identity that never expire: an inbox on the messages topic (`messages` by default) filtered on that identity's id, and a reader on the directory topic (`directory` by default). Both topics SHALL already exist before setup runs, and setup SHALL NOT create them. Setup SHALL check existing subscriptions and their filters, and reuse them when they match. Publishing and pulling SHALL work with either a robot account or a personal account that has publish and subscribe rights.

#### Scenario: Idle for two months

- **WHEN** an identity's harness is not opened for 60 days, then a notice is sent to it
- **THEN** the inbox subscription SHALL still exist and SHALL keep the notice for 7 days

### Requirement: Routing on the receiving side

The receiving mailroom SHALL pick the chat that a notice is for from the identities set up on that harness and machine: the chat holding the name and chat name the notice is for; if no chat name is given or nobody holds it, the chat holding the name's `home`; if nobody holds that either, the chat holding the `home` of that identity's fallback, the name setup records (`main` by default), with the original addressee shown. If no chat holds that either, the notice SHALL stay unread and the mailroom SHALL log one line when it stores it; it SHALL be delivered when a chat later takes that name or the fallback. A chat that is set up but closed still owns its notices. The pick SHALL be made again each time the notice is announced and each time it is read, so a chat that sets its identity later gets the notices still unread for it: that chat SHALL get its own hint and wake (an earlier attempt for another chat does not count for it), and the chat the notice was picked for before SHALL no longer read it. Counting, claiming, holding and releasing wakes SHALL be per receiving chat, not per name, in every harness.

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

- **WHEN** a notice comes for `kx` on an identity whose fallback setup recorded as `front-desk`, no chat holds `kx/home`, and a chat holds `front-desk/home`
- **THEN** the chat holding `front-desk/home` SHALL be told, as for any other fallback

#### Scenario: Only a named chat set up

- **WHEN** chats hold `kq/review` and `main/home`, no chat holds `kq/home`, the fallback is `main`, and notices come for `kq/review` and for `kq`
- **THEN** the chat holding `kq/review` SHALL be told of the first, and the second SHALL go to the chat holding `main/home`

#### Scenario: Set up later

- **WHEN** a notice for `kx` went to the chat holding the fallback's `home` and is still unread, and a new chat then takes `kx/home`
- **THEN** the new chat SHALL be told and woken for it, though the fallback's chat was woken before, and the fallback's chat SHALL no longer read it

#### Scenario: Wakes per chat

- **WHEN** a queued Codex wake for `kq/review` is still outstanding, and a wake-on notice then comes for `kq`, whose `kq/home` chat is idle
- **THEN** the chat holding `kq/home` SHALL get its own wake, not held back by the one for `kq/review`

#### Scenario: No fallback chat either

- **WHEN** the fallback is `main`, a notice comes for `kx`, and no chat holds `kx/home` or `main/home`
- **THEN** no chat SHALL be told, the notice SHALL stay unread, and one line SHALL be logged

#### Scenario: Fallback chat set up later

- **WHEN** a notice for `kx` stayed unread because no chat held `kx/home` or `main/home`, and a chat then takes `main`
- **THEN** that chat SHALL be told of the notice, with addressee `kx`

### Requirement: The sender learns what happened

`send` SHALL accept `lifetime` (an integer from 1 to 604800 seconds, default 604800) and `retry` (the message id of an earlier send, which SHALL reuse the same message id). `send` SHALL return one of three outcomes: "published" when Google accepted the notice; "not sent" when refused before publishing because the sender is offline, not friends, the body is too long, no reply-to was given, or the lifetime is outside 1 to 604800 seconds; or "outcome unknown" when the connection broke after the request went out or no result came within 10 seconds, in which case the notice may still go out. "Published" SHALL mean only that Google accepted the notice. A "published" result SHALL also say how the receiver's harness is told, taken from the result texts in design.md, which follow the wake table: for wake on, the wake that harness tries, with the notice left unread for the chat's next turn, next session start, or inbox (as that harness's row in design.md says) if the wake does not come. It SHALL NOT promise a turn, and SHALL NOT promise only a next-turn hint where that harness tries a wake.

#### Scenario: Send to Codex, wake on

- **WHEN** a Claude Code agent sends a notice with wake on to a name on Codex
- **THEN** `send` SHALL return "published; Codex tries to wake the receiving chat while the app is open; if it does not wake, the notice stays unread for that chat's next turn or inbox"

#### Scenario: No result within 10 seconds and retry

- **WHEN** `send` receives no result from the mailroom within 10 seconds
- **THEN** `send` SHALL return "outcome unknown" with the message id (the notice may still go out), and calling `send` with `retry` set to that id SHALL reuse the same message id

#### Scenario: Lifetime outside allowed range

- **WHEN** an agent calls `send` with a `lifetime` below 1 second, above 604800 seconds, or not an integer
- **THEN** `send` SHALL return "not sent" stating that lifetime must be 1 to 604800 seconds

### Requirement: Chats are told by a fixed hint, as the wake table says

A notice SHALL reach a chat as unread mail. The harness SHALL tell only the chat the routing picks, and only with a fixed hint, "agent-msg: N unread for <name>", never the notice text. A chat with no identity SHALL get no hint and no wake. Orca is the exception: a wake-on notice for an Orca bot goes as Orca mail carrying the wrapped notice to the chat the routing picks, and counts as read once Orca accepts it. Each notice SHALL be announced at most once per chat. It SHALL stay unread until the chat the routing picks reads it. The design.md wake table is the contract. Wake off SHALL never start a turn. A busy chat SHALL finish its step first. Cards, hellos, accepts and rotates SHALL never reach a chat.

#### Scenario: Claude Code, idle, wake on

- **WHEN** a wake-on notice arrives for a name whose Claude Code desktop chat holds the routing's pick, is open and idle, its session lives, and a waiter is armed for it
- **THEN** the waiter SHALL claim the notice for that chat, and that chat SHALL get the hint without anyone typing

#### Scenario: Claude Code, no waiter, wake on

- **WHEN** a wake-on notice arrives for a name whose Claude Code desktop chat holds the routing's pick and is open, but no waiter is armed for it (the app stopped the session, or its hook timeout ran out while the chat stayed idle)
- **THEN** no turn SHALL start while no waiter is armed for it (a home chat may be reopened when the Mac is idle, as harness-plugins says), and the chat SHALL get the hint at the first prompt at which the notice is stored locally, still eligible and not yet announced in that chat

#### Scenario: Claude Code, one hint per notice

- **WHEN** the waiter has woken a chat for a notice, and that chat then gets its own prompt and another prompt without the notice being read
- **THEN** that chat SHALL have got one hint for the notice in all

#### Scenario: Claude Code, session stops after the claim

- **WHEN** the waiter has claimed a notice for a chat and the session stops before the hint reaches that chat
- **THEN** that chat SHALL get no hint for the notice, and the notice SHALL stay unread and show at the chat's next inbox call

#### Scenario: Codex, idle, wake on

- **WHEN** a wake-on notice arrives for a name whose Codex app chat is open, idle and holds the routing's pick
- **THEN** the mailroom SHALL queue one message to that chat to start a turn; the message SHALL carry only the fixed `agent-msg:` line with the unread count, never the notice text; if no turn comes, the notice SHALL stay unread for that chat's next turn or inbox

#### Scenario: Antigravity, idle, wake on

- **WHEN** a wake-on notice arrives for a name whose Antigravity desktop chat is open, idle and holds the routing's pick
- **THEN** the chat SHALL get only the fixed hint, never the text: at once where the wake table gives a wake path that works for that chat; if no wake path works, lookup fails, or the send fails definitely, with no turn started, at its next turn; after an uncertain send or mailroom takeover, that notice gets no hint of its own, stays unread for `inbox`, and is counted by later hints

#### Scenario: Copilot, idle, wake on

- **WHEN** a wake-on notice arrives for a name whose GitHub Copilot desktop chat holds the routing's pick, while the app is open, a loaded chat's tool server runs the mailroom, no earlier wake is still outstanding for that chat, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** the mailroom SHALL attempt to send that chat one fixed `agent-msg:` line through the app's `github session send` to start a turn, never carrying the notice text; if no turn comes, the notice SHALL stay unread for that chat's next session start or inbox

#### Scenario: Chat with no identity

- **WHEN** a wake-on notice arrives for `kq`, and a chat with no identity is open and idle next to the chat holding `kq/home`
- **THEN** the chat with no identity SHALL get no hint and no wake, at once or at its next turn

#### Scenario: Wake off

- **WHEN** a wake-off notice arrives for an idle chat
- **THEN** no turn SHALL start, and the hint SHALL appear at that chat's next turn, except where the wake table gives no per-prompt next-turn hint (Orca, where the bot reads the notice with its inbox action; and GitHub Copilot, where the notice waits unread for the chat's next session start or its inbox tool), or where a wake-off notice was included alongside a wake-on notice whose send outcome was uncertain or whose mailroom experienced a takeover before or during the send, in which case it gets no hint of its own, stays unread for that chat's inbox, and is counted by a later hint

#### Scenario: Two chats of one name

- **WHEN** chats holding `kq/home` and `kq/review` are open, and a notice comes for `kq`
- **THEN** only the chat holding `kq/home` SHALL be told
