## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests and move the waker's tests
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 Move the waker and the glue of the Copilot tool server to `core/`; give the waker an optional question that it asks before a wake
- [x] 2.2 Ask the process list whether the GitHub Copilot app itself runs
- [x] 2.3 Add `plugins/orca/bin/copilot.js` and let `plugins/orca/worker.mjs` start, stop and restart it

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md`, the READMEs of the Copilot and Orca plugins and the Copilot skill
- [x] 3.2 Run the affected tests, `npm run spec:validate`, and at least four deliberate breaks in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/copilot-mailroom-in-orca/` as the last commit
