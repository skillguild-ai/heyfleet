## Why

At least two other projects on GitHub already use the name `agent-msg` for agent-to-agent messaging. Because nobody outside uses it yet, the owner renamed the product in one step to **heyfleet** ("messages between your AI agents in different apps, on one computer or several") with no alias, no second name, and no migration code (issue 164).

## What Changes

- Rename the package, command, plugins, marketplaces, tool servers, skills, hooks, data folder, error codes, environment variables, wire/signature/seal label, docs and specs from the old name to `heyfleet` (leaving `openspec/changes/archive/` and `spikes/` untouched). Because only the name changed across existing requirements, the scripted rename updated `openspec/specs/` directly as a one-time exception to the rule in `AGENTS.md` rather than duplicating every requirement in this delta. The renamed contracts visible to other programs are:
  - `secure-messages`: ML-DSA-65 signature context and wire/seal label `heyfleet/1`.
  - `identity-and-friends`: npm package `@skillguild/heyfleet`, CLI command `heyfleet` (`setup`, `doctor`, `rotate`, `connect`), data folder `~/.heyfleet`, and error code `HEYFLEET_CONFIG_CHANGED` (with the rest of `HEYFLEET_*`).
  - `harness-plugins`: repo source `skillguild-ai/heyfleet`, plugin/marketplace/skill/server names `heyfleet` (Antigravity server key `heyfleet`, combined `heyfleet_heyfleet`; Orca bot tool registration `heyfleet-orca`), Claude Code deny hook path `~/.heyfleet` (`.heyfleet`), Codex PreToolUse tool spelling `mcp__heyfleet__<tool>`, Codex and Copilot wake-line prefix `heyfleet:`, and CLI commands `heyfleet setup|doctor|rotate|connect`.
  - `message-delivery`: fixed unread hint `heyfleet: N unread for <name>` and Codex/Copilot wake-line prefix `heyfleet:`.
- Register Orca's bot tool server under `--name heyfleet-orca` so it does not collide with the Copilot plugin's `heyfleet` server in Orca chats (issue 171, point 3).
- Add one requirement (`One name, heyfleet`) to `openspec/specs/identity-and-friends/spec.md`:
  - One name (`heyfleet`), one npm package (`@skillguild/heyfleet`), one command (`heyfleet`), and one data folder (`~/.heyfleet`).
  - Wire, signature context, and seal associated-data label `heyfleet/1`; any message or card carrying another label is refused permanently and quietly (each delivery records one refusal line in the audit log and is acknowledged, with no endless retry and no friend change).
  - Nothing in heyfleet reads or writes `~/.agent-msg`, and no alias or migration code exists.
- Add an automated guard test that walks the tree (excluding `openspec/changes/`, `spikes/`, and `node_modules/`) and fails on any form of the old name in file names or contents, allowing only the exact `~/.agent-msg` mention in the `One name, heyfleet` requirement.
- Read `HEYFLEET_LIVE_PROJECT` and `HEYFLEET_LIVE_ROBOT` in `test/core/*.live.js` instead of a hard-coded project ID.
- Shorten the Google setup steps in `README.md`, update package/marketplace/manifest descriptions to lead with the tagline, bump version to `0.2.0`, and rebuild `plugins/*/core/`.

## Impact

- All living source files, plugins, manifests, marketplaces, skills, READMEs, `docs/design.md`, `AGENTS.md`, `openspec/specs/`, and tests outside `openspec/changes/archive/` and `spikes/`.
- `openspec/changes/one-name/` stays open until review is answered, then archives into `openspec/specs/identity-and-friends/spec.md`.
