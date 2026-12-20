# agent-msg
Short notices between one person's AI agents (Claude Code, Codex, Orca, Antigravity) over Google Pub/Sub

## Layout

- `core/`: the shared core. Edit it here only.
- `plugins/claude-code/`, `plugins/codex/`, `plugins/orca/`: one native plugin per harness; `plugins/antigravity/` comes with task 22. Each holds a committed copy of `core/` in its own `core/`, so an installed plugin needs no checkout of this repo.
- `openspec/`: the spec (`changes/add-agent-messaging/`).

## Setup

Run `node core/cli.js setup --harness <claude-code|codex|orca|antigravity>` once per machine and harness. During its checks in a terminal, setup asks once which **fallback** name receives notices addressed to names nobody set up (`main` by default); pass `--fallback <name>` to set it without asking (with no terminal and no option, setup records `main` and names `--fallback` to change it). Run `node core/cli.js doctor` to check the identity, subscriptions, fallback and mailroom.

Chats receive under a **name** (`whoami` with `name`, default chat `home`); a chat with no identity is temporary and sends with `from` and `reply_to`. A bot system is one way to use it (its names are bot names and its fallback is its Bot Father).

## Commands

Node 26. `npm ci --ignore-scripts` once.

- `npm run build`: copy `core/` into each plugin. Run it after every change to `core/` and commit the result; `npm test` fails while a copy is out of date.
- `npm test`: the tests (`node --test`). No network.
- `npm run test:live`: tests against the real Google project. Only when asked; never in CI.
- `npm run spec:validate`: check the spec with the pinned OpenSpec CLI. Run OpenSpec only through `node scripts/openspec.js ...`, which switches its usage statistics off (`OPENSPEC_TELEMETRY=0`); a bare `npx openspec` does not.
