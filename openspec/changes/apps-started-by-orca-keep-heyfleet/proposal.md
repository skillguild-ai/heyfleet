## Why

A desktop app started by Orca's computer use inherits environment variables from Orca's computer-use helper (`ORCA_COMPUTER_SIDECAR`, `ORCA_COMPUTER_SIDECAR_DEV_BUILD`, `ORCA_COMPUTER_USE_SCK_SCREENSHOTS`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). Because the four desktop plugins currently switch themselves off whenever any `ORCA_` variable is present, an app started that way turns Heyfleet off (seen on 2026-12-25 with the Codex app, where hooks stopped running so chats could not hold a name or read their inbox).

## What Changes

- Each desktop plugin (Claude Code, Codex, Antigravity and GitHub Copilot) stays on when its desktop app was started through Orca's computer use and carries only the computer-use helper's environment variables.
- Each desktop plugin still switches itself off inside an Orca chat or terminal, where Orca sets its chat, pane or terminal markers, and in its standalone command line.
- Update the four desktop-only requirements in `harness-plugins` so "inside Orca" means an Orca chat or terminal rather than any `ORCA_` environment variable, and add a scenario to each for an app started through Orca's computer use.
- Record the chosen marker set and rationale in `docs/design.md` and in each gate.

## Impact

- New shared helper `core/orca-env.js`, copied into `plugins/*/core/` by `npm run build`.
- `plugins/claude-code/lib/plugin.js`, `plugins/codex/scripts/gate.js`, `plugins/antigravity/scripts/gate.js`, `plugins/antigravity/sidecars/mailroom/start.sh`, `plugins/copilot/scripts/gate.js`.
- `docs/design.md` and the four plugin READMEs.
- No change to the wire format, store schema, tools, or user-visible commands.
