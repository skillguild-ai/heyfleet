## Why

In the live try of 0.2.2 a Codex chat that was not loaded woke as planned, but ChatGPT came to the front in the second of the opening, while the user worked in another app. `open -g` only means that macOS does not bring the app forward. Most likely ChatGPT does it itself when it gets the link.

## What Changes

- A chat is opened only when nobody has used the keyboard or the mouse for 5 seconds.
- When ChatGPT is in front within 3 seconds after the opening, the app that was in front before is brought back, once. Nothing is moved when the user went on in the meantime.
- The opening runs beside the waker's rounds, so that wakes for other chats do not wait for it.
- Requirement "A Codex chat that is not loaded is woken too" says so.

## Impact

- `plugins/codex/scripts/opener.js` and `waker.js`, `docs/design.md`, `plugins/codex/README.md`.
- No change to `hooks/hooks.json`, `core/`, the stored state, permissions or the version (0.2.2 is not published yet).
- What the user sees: ChatGPT can flash up for a moment.
