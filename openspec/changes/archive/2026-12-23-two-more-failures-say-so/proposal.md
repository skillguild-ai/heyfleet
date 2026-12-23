## Why

Since 2026-12-22 a mailroom that fails writes one line for each new problem. Reading the code on 2026-12-23 found two failures that still say nothing. In Codex, Copilot, Orca and Antigravity, a round of waking chats that fails each second wakes no chat and leaves no trace, or in the mailroom for Copilot in the Orca plugin a line each second. The logs of the Orca and Antigravity plugins also get a line for each failing try, with the raw text of the error, which can hold the path of a folder. In every app, a message that fails for a temporary reason goes back to Google in silence: when Google's public keys cannot be reached for hours, notices do not arrive and nothing says why. `doctor` also gives a wrong reason for a missing subscription: it may have expired, but setup makes each one without an expiry.

## What Changes

- Codex, Copilot, Orca and Antigravity write one line for each new problem of waking chats, in the way of the lines of the mailroom.
- The logs of the Orca and Antigravity plugins follow the rule of the tool servers: one line for each new problem, in safe words, with `heyfleet doctor`.
- A temporary failure of a message is reported once for each new problem in every app, also in the logs of the Orca and Antigravity plugins, without a token, a key, an account, a path or the text of a message.
- `doctor` says that a missing subscription was most likely deleted.

## Impact

- `core/problems.js` (new: the words and the 10 minutes, until now in `core/tool-server.js`), `core/tool-server.js`, `core/receive.js`, `core/account-proof.js`, `core/copilot-server.js`, `core/setup.js` and the built copies under `plugins/*/core/`; `plugins/codex/scripts/server.js`, `plugins/orca/bin/mailroom.js`, `plugins/orca/bin/copilot.js`, `plugins/antigravity/sidecars/mailroom/main.js`.
- `docs/design.md`. The version becomes 0.5.0.
- What is stored and acknowledged stays as it is. No new option, table, file on disk or permission.
