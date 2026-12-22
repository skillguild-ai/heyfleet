## MODIFIED Requirements

### Requirement: One mailroom per identity

Each identity SHALL have at most one active mailroom at a time. The mailroom is a program, not an AI, and only it talks to Google. It pulls the identity's inbox and directory, checks each message, stores it, acknowledges it, hands it to the right chat, and publishes what the chats send and what the owner changes. In each harness it runs where design.md says. A process that has lost the mailroom role SHALL stop pulling, committing and acknowledging. Where the mailroom runs in open chats' processes, another of them SHALL take over within one minute when the active one stops.

#### Scenario: Two chats open

- **WHEN** two Claude Code chats of the same identity are open
- **THEN** only one SHALL pull from Google at a time

#### Scenario: Mailroom chat closed

- **WHEN** the chat whose process runs the mailroom is closed while another chat of that identity stays open
- **THEN** the other chat's process SHALL become the mailroom within one minute

#### Scenario: Paused mailroom wakes up late

- **WHEN** the active mailroom is paused, another process takes over, and the first one then resumes
- **THEN** the first SHALL NOT commit, acknowledge or pull anything more

#### Scenario: Config unreadable or identity settings changed

- **WHEN** `config.json` cannot be read or parsed, or changes `project`, `account` or `robot` while a mailroom holds the lease
- **THEN** the mailroom SHALL stop pulling and publishing, release its lease, and stay in standby until `config.json` matches again or the process restarts

### Requirement: Messages wait while no mailroom runs

When no mailroom of an identity is running, its messages SHALL wait in Google for up to 7 days. When a mailroom starts, it SHALL keep pulling.

#### Scenario: Codex opened next day

- **WHEN** a notice is sent to a name on Codex while the Codex app is closed, and the app is opened the next day
- **THEN** the notice SHALL be in the inbox of the chat that holds that name soon after the Codex mailroom starts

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

- **WHEN** an agent makes a fresh `send` with an integer `lifetime` below 1 second or above 604800 seconds, or with a `lifetime` that is not a whole number (directly or over MCP)
- **THEN** an out-of-range integer or a direct non-integer call SHALL return "not sent" stating that lifetime must be 1 to 604800 seconds, and a non-integer `lifetime` over MCP SHALL be refused before `send` runs with JSON-RPC error `-32602` stating `"invalid arguments: argument lifetime must be of type integer"`

#### Scenario: Retry after an unknown outcome stays unknown

- **WHEN** a notice had an attempt that may have reached Google with an unknown outcome, and a later publisher attempt on `retry` fails definitely (Google refuses, the sender is offline, or the friend was removed)
- **THEN** `send` SHALL still return "outcome unknown" with the same message id rather than "not sent"
