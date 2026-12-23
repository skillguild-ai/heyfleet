## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests, one of them reading the notice in the Home Chat
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 Ask Orca whether a bot still has a chat, closed ones included (`plugins/orca/lib/bots.js`)
- [x] 2.2 Give up the name of a deleted chat after a refusal (`plugins/orca/lib/waker.js`, `bin/mailroom.js`)

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and `plugins/orca/README.md`
- [x] 3.2 Run the affected tests, `npm run spec:validate` and a hand mutation check in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/orca-deleted-chat/` as the last commit
