## Why

On 2026-12-22 the ChatGPT app was restarted, and two wake-on notices then came for a named Codex chat. The waker queued a line for each with success, but no turn started for half an hour (issue 179). Codex starts a queued message only in a chat that the app has loaded. Opening the documented link `codex://threads/<id>` once in the background loaded the chat, and the waiting line started by itself.

## What Changes

- When a queued line has waited 30 seconds, the Codex waker opens its chat once, in the background, with that link. It does not do so while ChatGPT is in front, or while the chat can still be busy with a turn.
- The plugin now knows when its line has started, because its prompt hook sees the line. While a line waits, no second one is queued to that chat.
- A line that starts when nothing is unread any more is stopped by the prompt hook before the model runs. `codex queue` has no command that takes a line back.
- Requirement "Codex plugin in the Codex app" says the new rule for the waiting line, and a new requirement "A Codex chat that is not loaded is woken too" says when a chat is opened.

## Impact

- `plugins/codex/scripts/opener.js` (new), `waker.js`, `hint.js` and `server.js` in the same folder.
- `docs/design.md` and `plugins/codex/README.md`.
- No change to `hooks/hooks.json`, `core/`, permissions, the wire format or the database schema. Two new kinds of `state` key, `codex-active:<chat>` and `codex-last-open`.
- After the update the user trusts the two hooks again, as after every update of this plugin.
- macOS only. Elsewhere nothing changes.
