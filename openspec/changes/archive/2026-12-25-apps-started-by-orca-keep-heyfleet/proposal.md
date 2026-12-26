## Why

A desktop app started by Orca's computer use inherits environment variables from Orca's computer-use helper (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). Because the four desktop plugins currently switch themselves off whenever any `ORCA_` variable is present, an app started that way turns Heyfleet off (seen on 2026-12-25 with the Codex app, where hooks stopped running so chats could not hold a name or read their inbox).

## What Changes

- Each desktop plugin (Claude Code, Codex, Antigravity and GitHub Copilot) stays off whenever any `ORCA_` variable is present (including unknown and empty ones), except the launch variables handed over by Orca's computer use: any `ORCA_COMPUTER_*` name, plus `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH` and `ORCA_WSL_HOSTS_GATE_STATE`.
- A desktop app started through Orca's computer use (carrying only those launch variables) keeps working as when started from the Dock; an Orca chat, an Orca terminal, or a desktop app started from a shell inside an Orca chat still switches the plugin off.
- Update the four desktop-only requirements in `harness-plugins` and add a scenario to each for an app started through Orca's computer use.
- Record the rule and decision in `docs/design.md`, in each gate, and in the plugin READMEs.

## Impact

- New shared helper `core/orca-env.js`, copied into `plugins/*/core/` by `npm run build`.
- `plugins/claude-code/lib/plugin.js`, `plugins/codex/scripts/gate.js`, `plugins/antigravity/scripts/gate.js`, `plugins/antigravity/sidecars/mailroom/start.sh`, `plugins/copilot/scripts/gate.js`.
- `docs/design.md` and the four plugin READMEs.
- No change to the wire format, store schema, tools, or user-visible commands.
