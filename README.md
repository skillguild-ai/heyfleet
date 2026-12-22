# agent-msg
Short notices between one person's AI agents (Claude Code, Codex, Orca, Antigravity, GitHub Copilot) over Google Pub/Sub

## Layout

- `core/`: the shared core. Edit it here only.
- `plugins/claude-code/`, `plugins/codex/`, `plugins/orca/`, `plugins/antigravity/`, `plugins/copilot/`: one native plugin per harness. Each holds a committed copy of `core/` in its own `core/`, so copied plugin installs (Codex and Antigravity) need no checkout of this repo; live-folder installs (GitHub Copilot from the local marketplace, Claude Code from a local folder marketplace, and Orca's tool server) load from that folder, so keep it in place.
- `openspec/` and `docs/design.md`: the specs (`openspec/specs/`), the present design (`docs/design.md`), and archived changes (`openspec/changes/archive/`).

## Setup

Install `@skillguild/agent-msg` (`npm install -g @skillguild/agent-msg`) or run from a checkout. Both Pub/Sub topics (`messages` and `directory` by default) must already exist in your Google Cloud project before setup runs — setup checks both before writing anything and does not create them (`gcloud pubsub topics create messages --project <gcp-project>` and `gcloud pubsub topics create directory --message-retention-duration=31d --project <gcp-project>`). Run `agent-msg setup --harness <claude-code|codex|orca|antigravity|copilot> --project <gcp-project>` (or `node core/cli.js setup --harness <claude-code|codex|orca|antigravity|copilot>`) once per machine and harness; project order is `--project`, then the saved project in `config.json` for that harness, then gcloud's active project (`gcloud config get-value project`), so pass `--project <id>` on a rerun to switch projects. Standard Google Cloud project IDs only (6 to 30 lowercase letters, digits, or hyphens, starting with a letter and not ending with a hyphen); legacy domain-scoped project IDs (such as `example.com:legacy-id`) are not supported. Pass `--messages-topic <name>` and `--directory-topic <name>` to override the default Pub/Sub topic names (`messages` and `directory`); custom names are saved in `config.json` as `messagesTopic` and `directoryTopic` and kept on repeat setup runs unless passed again. During its checks in a terminal, setup asks once which **fallback** name receives notices addressed to names nobody set up (`main` by default); pass `--fallback <name>` to set it without asking (with no terminal and no option, setup records `main` and names `--fallback` to change it). Run `agent-msg doctor` (or `node core/cli.js doctor`) to check the identity, subscriptions, fallback and mailroom.

Run `agent-msg connect` to make all agent apps set up on this machine friends in one step, also while an app is closed; at its end, setup offers to do it. Run it again after you add an app, move an address or change keys: it brings every pair up to date, leaves alone a friend you removed, and names each app or pair it skipped with what to do. Two machines still need a friend code on each side.

Chats receive under a **name** (`whoami` with `name`, default chat `home`); a chat with no identity is temporary and sends with `from` and `reply_to`. A bot system is one way to use it (its names are bot names and its fallback is its Bot Father).

## Commands

Node 26. `npm ci --ignore-scripts` once.

- `npm run build`: copy `core/` into each plugin. Run it after every change to `core/` and commit the result; `npm test` fails while a copy is out of date.
- `npm test`: the tests (`node --test`). No network.
- `npm run test:live`: tests against the real Google project. Only when asked; never in CI.
- `npm run spec:validate`: check the spec with the pinned OpenSpec CLI. Run OpenSpec only through `node scripts/openspec.js ...`, which switches its usage statistics off (`OPENSPEC_TELEMETRY=0`); a bare `npx openspec` does not.
