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
- Archive the change before final review approval, as part of the pull request that finishes it, so the pull request head at merge matches the reviewed head. Never add an archive commit after review approval. Run `npm run spec:validate` while the change is still open, before archiving it: `npm run spec:validate` runs `validate --all` (checking main specs, open changes, and lifecycle config) and `validate --changes --strict` (strict validation on open changes); it does not check `openspec/changes/archive/`.
- A repair that makes the code do what the spec already says needs no change folder.

## Tests

- Start a behaviour change with a failing test written before the implementation, and commit the red test before writing the code that makes it pass.
- Have someone other than the implementer write the tests from the requirement and the public interface. The implementer does not edit, weaken, or skip the author's tests to reach green; send disputed tests back to their author.
- Before calling code changes done, run a hand mutation check in a scratch copy (never in the live working tree): break the changed risky logic on purpose to confirm a test fails, then discard the scratch copy. Skip it and say why when the change has no real logic (such as docs or plain wiring).
- Tests drive time themselves, with an injected or fake clock or with explicit events. No sleep, no real timeout, and no race against a fixed time decides a result. A safety limit on how long a test may run is fine, and any stopped run (exit 124, `cancelled > 0`, a timeout line, or a killed process) has no result — never report it as passed or failed.

## Review and merge

- Every pull request (including docs, configuration, version bumps, and reverts) needs an independent review from a different company's model or reviewer before merge.
- Record the approval publicly on the pull request using the 7-character prefix of the exact head commit SHA being approved, after all review findings and checks are settled.
- Merge only when the pull request head equals that reviewed head, with green CI checks and `gh pr merge --match-head-commit <full 40-character reviewed head sha>` (a squash merge writes a new commit on `main`, while `--match-head-commit` locks the pull request head). Any commit pushed after approval invalidates that review record and needs a fresh review at the new head.

## Commands and copies

- Run `npm test` for unit tests and `npm run spec:validate` to check the specs, lifecycle config, and open changes (run it while a change is still open, before archiving it, so open changes get full `--strict` validation before merging into `openspec/specs/`).
- Run `npm run test:live` only when asked.
- Run OpenSpec only through `node scripts/openspec.js`, which switches its usage statistics off.
- Edit shared code in `core/` only. Never edit `plugins/*/core/` by hand; run `npm run build` to regenerate the byte-identical plugin copies and verify them with `test/build.test.js`.
- In comments and texts, give the reason and the date, not the number of an issue or a pull request. A test file that has a number in its name keeps it.
- Write the name as **Heyfleet** where a person reads it: titles, sentences, display names. Keep `heyfleet` where it is typed or read by a program: the command, the package, ids, folders, tool servers, log lines, and the start `heyfleet:` of the lines in a chat. The capital is for what a user reads: pages, tool answers and status texts; the design, the specs and comments follow when a sentence is changed anyway.

## Live-test safety

- Never overwrite a live install of Heyfleet (a published package or plugin in daily use) with an unversioned test build.
- Run test builds in an isolated folder or home, and tag any test build version as `-test.<n>` rather than reusing a published version.
- If a live test must touch a live install, restore the published release in the same step and verify the installed version afterwards.

## Public-PR hygiene

- This repository is public. Keep private names, personal email addresses, local home-folder paths, internal bot or chat names, machine names, and private project IDs out of code, tests, docs, commits, issues, and pull requests.
- Use a GitHub noreply commit address, refer to the repository owner as "the maintainer", and use plain placeholders (such as `someone` or `example.com`) when an example needs one.
- Run `test/public-texts.test.js` and `test/product-name.test.js` before opening a pull request.
