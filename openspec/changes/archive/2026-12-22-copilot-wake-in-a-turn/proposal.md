## Why

A wake-on notice can come while its Copilot chat is in a turn. The app queues the wake behind that turn. The agent sees it only when the turn is over, and if it read the notice before that, the queued wake starts a turn for nothing. The user expects an urgent notice to come into the running turn, as a message of their own can (issue 172; issue 171, point 2).

## What Changes

- After a wake that was sent well, the waker looks for its own line in the chat's queue in the app and moves it into the running turn.
- Only our own line is moved: it is found by its exact text and named by its id. A message that the user queued stays where it is.
- Whatever goes wrong after the send changes nothing: the wake counts as sent, as before. An idle chat, or one that is not loaded, is woken as before.

## Impact

- `core/copilot-waker.js` (`copilotSend`) and its built copies in `plugins/*/core/`. The waker of a loaded chat and the one in the Orca plugin both get it.
- `docs/design.md`, `plugins/copilot/README.md`.
- No new option, state or database change. Two more undocumented commands of the app are used: `github session queue` and `github session queue send-now`.
