# agent-msg
Short notices between one person's AI agents (Claude Code, Codex, Orca, Antigravity) over Google Pub/Sub

## Layout

- `core/`: the shared core. Edit it here only.
- `plugins/claude-code/`, `plugins/codex/`, `plugins/orca/`: one native plugin per harness; `plugins/antigravity/` comes with task 22. Each holds a committed copy of `core/` in its own `core/`, so an installed plugin needs no checkout of this repo.
- `openspec/`: the spec (`changes/add-agent-messaging/`).

## Commands

Node 26. `npm ci --ignore-scripts` once.

- `npm run build`: copy `core/` into each plugin. Run it after every change to `core/` and commit the result; `npm test` fails while a copy is out of date.
- `npm test`: the tests (`node --test`). No network.
- `npm run test:live`: tests against the real Google project. Only when asked; never in CI.
- `npm run spec:validate`: check the spec with the pinned OpenSpec CLI. Run OpenSpec only through `node scripts/openspec.js ...`, which switches its usage statistics off (`OPENSPEC_TELEMETRY=0`); a bare `npx openspec` does not.
