## Why

An audit on 2026-12-23 compared the texts, the code and the tests. Three things can mislead a user: one notice that cannot be encoded holds up everything behind it in the outbox, for up to 7 days; the text of a notice can look like a second notice or like a report of Heyfleet itself; and the item in Orca's status bar says that all is well while Heyfleet does not run.

## What Changes

- A notice that cannot be encoded is answered "not sent" with the reason, or "outcome unknown" when an earlier attempt may have gone out. A message of another kind that cannot be encoded waits. Neither holds up the rows behind it.
- `inbox` and Orca mail put `> ` in front of a line of a notice's text that starts like a first line of Heyfleet. The stored text and all other lines stay as they are.
- The status bar item gets a fifth form, `Heyfleet problem`, for a mailroom that does not run or cannot work.
- When the Orca mailroom ends at each start with the same line, Orca's log gets the line once.
- A `config.json` without a project, account, person or machine counts as no setup, so the line at the start names the file and `heyfleet doctor`.
- `rotate` names the same step for a damaged `identity.json` as `setup` and `doctor`.
- The answers of `whoami`, `send` and `inbox` to a chat with no name say what is missing, and offer no step to take a name.
- A record of a Claude Code waiter whose time ended more than a minute ago no longer keeps the chat without a waiter.
- The tooltip in the first minute after midnight does not contradict itself.

## Impact

- `core/publisher.js`, `core/tools.js`, `core/tool-server.js`, `core/chats.js`, `core/mailroom.js`, `core/rotate.js`, `core/setup.js`.
- The Orca plugin (worker, mailroom, status bar item, reopener) and the waiter of the Claude Code plugin.
- `docs/design.md`, `PRIVACY.md`, the pages of the plugins, a picture and two manifests.
- No change to the wire format, the tables of the store or the log of messages.
