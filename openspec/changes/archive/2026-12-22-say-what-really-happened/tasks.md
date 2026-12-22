## 1. Spec and design

- [x] 1.1 Create `openspec/changes/say-what-really-happened/` with `proposal.md`, `tasks.md`, and delta specs for `identity-and-friends` and `harness-plugins`
- [x] 1.2 Update `docs/design.md` sentences covering `setup` (`--robot`, mailroom-published card), `rotate` (dynamic topics, project ID check, three post-rotation outcomes), `connect` (project ID check), `friends list`/`add`, and `inbox`

## 2. Independent tests (red first)

- [x] 2.1 Write `interface.md` and have a separate test author write offline tests covering all eight bug fixes plus the 24-hour boundary test for second setup
- [x] 2.2 Run the new tests before implementation and verify clean red failures for each bug fix (and green boundary guard where the code is already right)

## 3. Implementation and build

- [x] 3.1 Export `validProject` from `core/setup.js`, refuse empty/blank `--robot` in Phase 1, and record `'card'` in `changes` when a live mailroom publishes the card while `setup` waits; update `core/cli.js` to print `"the running mailroom published it"`
- [x] 3.2 Update `core/rotate.js` (and `core/cli.js` notes output) to check `validProject` in Phase 1, use `topicsReader` for `publishCard`, `cardFresh` (`wanted`), and `createPublisher`, and report all three post-rotation outcomes truthfully (`card: 'published'` and exit 0 when only sending queued rotate notices stopped)
- [x] 3.3 Update `core/connect.js` to check `validProject(config.project)` and leave out identities with an invalid project ID with `reason: 'setup'` and a plain reason without quoting config text
- [x] 3.4 Update `core/tools.js` so `inbox` reads chat identity inside the read transaction, `friends` `list` shows address and account from the card matching a `waiting-for-card` entry's exact code, and `friends` `add` returns `status: 'cancelled'` with one plain sentence when cancelled while waiting
- [x] 3.5 Run `npm run build` and verify affected unit tests and `npm run spec:validate` pass

## 4. Verification and archive

- [x] 4.1 Run at least four deliberate mutation breaks in a scratch copy and verify each is caught by tests
- [x] 4.2 Address PR 154 review findings (one place deciding rotate's note by pending count, card unconfirmed wording, damaged/changed config note prerequisite, remove both retry loops, design.md card-step wording, and test-author updates)
- [x] 4.3 Archive `openspec/changes/say-what-really-happened/` as the last commit after review
