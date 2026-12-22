## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 After a send that ended well, let `copilotSend` in `core/copilot-waker.js` find its own line in the chat's queue and move it into the running turn, then run `npm run build`

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and `plugins/copilot/README.md`
- [x] 3.2 Run the affected tests, `npm run spec:validate`, and at least four deliberate breaks in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/copilot-wake-in-a-turn/` as the last commit
