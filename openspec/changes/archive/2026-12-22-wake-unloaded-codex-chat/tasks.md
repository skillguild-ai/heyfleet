## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 Keep a queued line as waiting until the prompt hook sees it, and queue no second line meanwhile
- [x] 2.2 Ask which app is in front, and open a chat in the background once for a line that waits
- [x] 2.3 Stop a line that is no longer needed in the prompt hook

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and the README of the Codex plugin
- [x] 3.2 Run the affected tests, `npm run spec:validate`, and at least four deliberate breaks in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/wake-unloaded-codex-chat/` as the last commit
