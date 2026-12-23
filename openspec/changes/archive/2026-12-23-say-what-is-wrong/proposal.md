## Why

An audit on 2026-12-22 found places that say nothing when something is wrong, and places whose advice cannot help. In Claude Code, Codex and Copilot a mailroom that Google refuses, or that cannot read `config.json`, left no trace. Some problems of `doctor` and `setup` named no step. A worker of an Orca bot was told to call `whoami` with a name, which is always refused for it. A Codex chat that was started in a terminal was told to trust the hooks, which changes nothing there.

## What Changes

- The tool server of Claude Code, Codex and Copilot writes one line for each new problem of its mailroom, also when `config.json` cannot be read or is damaged.
- `doctor` and `setup` name a step for a damaged identity, a subscription or a `store.db` that cannot be read, and an own card that setup cannot replace.
- A worker of an Orca bot gets answers that fit it, and in Orca the description of `whoami` asks for the chat name.
- Codex's advice for a chat without a ticket names the second cause: a chat that was started in a terminal can take no name, and a new chat in the app can.

## Impact

- `core/tool-server.js`, `core/pubsub.js`, `core/setup.js`, `core/tools.js` and the built copies under `plugins/*/core/`; `plugins/orca/bin/server.js`.
- `docs/design.md` and `plugins/codex/README.md`.
- No new option, table, file or permission. The wire format stays as it is.
