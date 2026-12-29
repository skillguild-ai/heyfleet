# Heyfleet

## Specs and design

- `openspec/specs/` says what Heyfleet does now.
- `docs/design.md` says how it works now.
- `openspec/changes/archive/` holds what was done and tested.
- A change of behaviour starts with one change folder in `openspec/changes/<name>/`. A small change has one issue. A large one has one issue for each step of its task list, and each step is built and reviewed on its own. Its last pull request also updates `docs/design.md` and archives the change.
- The maintainer says yes to a specification before its code is written: what a user can do, must do and must allow, what is kept, sent, spent or deleted, and what is promised. Work that follows it needs no further question.
- The same holds when one of these points has to change, small or big, also in the middle of the work and after a review finding. Only that part waits. A review is not a yes.
- Decide the rest yourself. Write a decision that somebody may ask about into the change's `design.md`, under Decisions, or into `docs/design.md` when there is no change folder: what, why, its drawbacks, what else was possible, the date, and who decided, `AI` or `maintainer`.
- Do not edit `openspec/specs/` by hand. New or changed requirements enter by archiving a change. Only a Purpose or a typing error may be corrected directly.
- Archive the change as the last commit, once the review is answered. `validate --all` checks the main specs and open changes, not the archive.
- A repair that makes the code do what the spec already says needs no change folder.

## Tests

- Tests drive time themselves, with an injected or fake clock or with explicit events. No sleep, no real timeout and no race against a fixed time decides a result. A safety limit on how long a test may run is fine, and a run stopped by that limit has no result.

## Commands and copies

- Run `npm test` for unit tests and `npm run spec:validate` to check the specs.
- Run `npm run test:live` only when asked.
- Run OpenSpec only through `node scripts/openspec.js`, which switches its usage statistics off.
- Edit shared code in `core/` only. The plugin copies under `plugins/*/core/` are written by `npm run build`, never by hand.
- In comments and texts, give the reason and the date, not the number of an issue or a pull request. A test file that has a number in its name keeps it.
- Write the name as **Heyfleet** where a person reads it: titles, sentences, display names. Keep `heyfleet` where it is typed or read by a program: the command, the package, ids, folders, tool servers, log lines, and the start `heyfleet:` of the lines in a chat. The capital is for what a user reads: pages, tool answers and status texts; the design, the specs and comments follow when a sentence is changed anyway.
