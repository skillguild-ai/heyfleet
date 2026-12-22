## MODIFIED Requirements

### Requirement: The sender learns what happened

`send` SHALL accept `lifetime` (an integer from 1 to 604800 seconds, default 604800) and `retry` (the message id of an earlier send, which SHALL reuse the same message id). `send` SHALL return one of three outcomes: "published" when Google accepted the notice; "not sent" when refused before publishing because the sender is offline, not friends, the body is too long, no reply-to was given, or the lifetime is outside 1 to 604800 seconds; or "outcome unknown" when the connection broke after the request went out or no result came within 10 seconds, in which case the notice may still go out. "Published" SHALL mean only that Google accepted the notice. A "published" result SHALL also say how the receiver's harness is told, taken from the result texts in design.md, which follow the wake table: for wake on, the wake that harness tries, with the notice left unread for the chat's next turn, next session start, or inbox (as that harness's row in design.md says) if the wake does not come. It SHALL NOT promise a turn, and SHALL NOT promise only a next-turn hint where that harness tries a wake.

#### Scenario: Send to Codex, wake on

- **WHEN** a Claude Code agent sends a notice with wake on to a name on Codex
- **THEN** `send` SHALL return "published; Codex tries to wake the receiving chat while the app is open; if it does not wake, the notice stays unread for that chat's next turn or inbox"

#### Scenario: Send to Copilot, wake on

- **WHEN** a Claude Code agent sends a notice with wake on to a name on Copilot
- **THEN** `send` SHALL return "published; Copilot tries to wake the receiving chat while the app is open and a chat is loaded; if it does not wake, the notice stays unread for that chat's next session start or inbox"

#### Scenario: No result within 10 seconds and retry

- **WHEN** `send` receives no result from the mailroom within 10 seconds
- **THEN** `send` SHALL return "outcome unknown" with the message id (the notice may still go out), and calling `send` with `retry` set to that id SHALL reuse the same message id

#### Scenario: Lifetime outside allowed range

- **WHEN** an agent calls `send` with a `lifetime` below 1 second, above 604800 seconds, or not an integer
- **THEN** `send` SHALL return "not sent" stating that lifetime must be 1 to 604800 seconds
