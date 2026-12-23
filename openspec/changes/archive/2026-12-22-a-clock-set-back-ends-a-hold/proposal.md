## Why

After a wake, the Codex and the Copilot mailroom hold further wakes for that chat for 15 minutes. That hold had no protection against a clock that is set back: a clock corrected by one day held the wakes of the chat for a day (found by reading on 2026-12-22). The other waits of the Codex mailroom have one, but the spec and the design said that such a clock makes none of them longer, which is not so: a wait can become longer, up to nearly three times as long when the clock goes back right before the end of the wait.

## What Changes

- The 15 minute hold follows the rule of the other waits: it is over when the clock is 15 minutes or more away from the time of the wake, before or after it.
- The spec and the design say what a clock that was set back can do to these times.

The same pull request repairs the guard on `~/.heyfleet` in the Claude Code plugin. The spec already says what it must deny, so it has no part in this change.

## Impact

- Spec `harness-plugins`: "A Codex chat that is not loaded is woken too", and a new requirement on the hold. `docs/design.md`, "A Codex chat that is not loaded".
- `plugins/codex/scripts/waker.js`, `core/copilot-waker.js` and its copies under `plugins/*/core/`.
