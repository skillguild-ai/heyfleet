## 1. Spec and design

- [x] 1.1 Create `openspec/changes/two-friends-one-address/` with `proposal.md`, `tasks.md`, and `specs/identity-and-friends/spec.md`
- [x] 1.2 Add short sentences to `docs/design.md` where `send` addressing and outcomes are described

## 2. Independent tests (red first)

- [x] 2.1 Write `interface.md` and have a separate test author write offline tests in `test/core/*issue165*.test.js`
- [x] 2.2 Run the new tests and read the red failures before writing production code

## 3. Implementation, build, and checks

- [x] 3.1 Update `core/tools.js` so `send` refuses ambiguous addresses held by multiple confirmed friends (or multiple added peers with no confirmed friend) and `friends` `list` marks every entry sharing an address
- [x] 3.2 Run `npm run build`, run affected unit tests, and run `npm run spec:validate`
- [x] 3.3 Run at least four deliberate breaks in a scratch copy inside the task folder and confirm tests catch each

## 4. Review fixes (PR 166) and archive

- [x] 4.1 Add independent red tests for PR 166 review findings (atomic `send` lookup+enqueue, missing-key confirmed friend, single-snapshot `friends list`, updated refusal wording and acceptance-before-card recovery, legacy unpinned friend)
- [x] 4.2 Fix PR 166 findings in `core/tools.js`, rebuild `plugins/*/core/`, run affected tests, `npm run spec:validate`, and at least three deliberate breaks in a scratch copy
- [x] 4.3 Archive `openspec/changes/two-friends-one-address/` as the last commit and validate merged spec
