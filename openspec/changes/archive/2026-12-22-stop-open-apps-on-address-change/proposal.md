## Why

When `agent-msg setup` changes the `person` or `machine` part of an identity's address (`--person`, `--machine`), an app or mailroom that was already open keeps the old address in memory (issue 142). Because `topicsReader` checks only `project`, `account` and `robot`, the open mailroom treats the new card published by setup as mismatched and overwrites it with a card carrying the old address, while `whoami` and `send` in open chats keep reporting or using the old address.

## What Changes

- Add an `identity-and-friends` requirement (`Open apps stop when setup changes the address`) so that when `config.json` changes `person` or `machine` (including a field missing where it stood before, or added where it was missing), any open mailroom stops publishing and releases its lease rather than republishing the old address, `core/tool-server.js` logs `AGENT_MSG_CONFIG_CHANGED` once per change to stderr, `whoami` and `send` in open chats refuse with plain-words advice to quit the app and open it again (naming Claude, Codex, Orca, Antigravity, or GitHub Copilot where known), and `setup` reports a one-line note with that same advice only when this run actually replaced `config.json` with another address.
- Keep working apps running when `person` or `machine` differs only in letter case or surrounding spaces, or when setup runs again with the same names.
- Update the `Moved address on another machine` scenario in `New keys keep the same inbox` and the matching sentences in `docs/design.md`.

## Impact

- `core/pubsub.js`, `core/tools.js`, `core/tool-server.js`, `core/setup.js`, and built plugin copies under `plugins/*/core/`.
- `plugins/antigravity/scripts/server.js`, `plugins/antigravity/sidecars/mailroom/main.js`, and `plugins/orca/bin/server.js`.
- `docs/design.md` and `openspec/changes/stop-open-apps-on-address-change/`.
- Leaves READMEs, skills, and issue 138's topic-check behaviour unchanged.
