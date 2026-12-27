## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests from the issue, this change and that interface
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 The background process: the gate again, one process per identity, the mailroom and the waker, its end when the app-server is gone or on a signal
- [x] 2.2 The tool server starts it when none runs, at its start and once a minute, only from `main()`

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and the README of the Codex plugin
- [x] 3.2 Run `npm test`, `npm run spec:validate`, and at least four deliberate breaks in a scratch copy
- [ ] 3.3 Answer the review, then archive `openspec/changes/codex-mailroom-lives-with-the-app/` as the last commit
