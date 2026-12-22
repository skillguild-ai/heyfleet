# agent-msg

## Specs and design

- `openspec/specs/` says what agent-msg does now.
- `docs/design.md` says how it works now.
- `openspec/changes/archive/` holds what was done and tested.
- A change of behaviour starts with one change folder in `openspec/changes/<name>/` for one issue. Its last pull request also updates `docs/design.md` and archives the change.
- Do not edit `openspec/specs/` by hand. New or changed requirements enter by archiving a change. Only a Purpose or a typing error may be corrected directly.
- Archive the change as the last commit, once the review is answered. `validate --all` checks the main specs and open changes, not the archive.
- A repair that makes the code do what the spec already says needs no change folder.

## Short names in old comments and in the specs

- Old comments and the specs use short names for files that have moved.
- `design.md` with a present section (such as `"Friend states"`) means `docs/design.md`.
- Spike, trial, acceptance and live-check sections are in `openspec/changes/archive/2026-12-21-add-agent-messaging/design.md`.
- `task <n>` means `openspec/changes/archive/2026-12-21-add-agent-messaging/tasks.md`.
- Requirement names are in `openspec/specs/<name>/spec.md`.

## Commands and copies

- Run `npm test` for unit tests and `npm run spec:validate` to check the specs.
- Run `npm run test:live` only when asked.
- Run OpenSpec only through `node scripts/openspec.js`, which switches its usage statistics off.
- Edit shared code in `core/` only. The plugin copies under `plugins/*/core/` are written by `npm run build`, never by hand.
