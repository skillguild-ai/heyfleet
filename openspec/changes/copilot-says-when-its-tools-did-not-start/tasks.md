## 1. Independent tests (red first)

- [x] 1.1 A separate test author writes tests from the issue, this change and the public interface: the start record and its cleanup; the line in a resumed chat with no record; the line also when only another chat's record or a dead process of this chat is there; no line with a live record of this chat, for source `new` or `startup`, in a chat with no name, or on an error in the check; the second look after about 1.5 s; the waker's log line and none after a healthy wake
- [x] 1.2 Run them before the code and read the expected failures

## 2. Implementation

- [x] 2.1 `core/copilot-starts.js`: write, clean up and read the start records; `npm run build`
- [x] 2.2 The tool server writes its record at start; the session-start hook adds the line; the waker checks after a wake and logs
- [x] 2.3 Update `docs/design.md` and `plugins/copilot/README.md`

## 3. Checks

- [x] 3.1 Run `npm test` and `npm run spec:validate`
- [x] 3.2 Run at least four deliberate breaks in a scratch copy and confirm each is caught by a test

## 3b. Review round 1

- [x] 3b.1 The test author adds tests: an unwritable folder of records (the real tool server) gives no line and keeps the hint, in the hook and in the waker; a record that could not be written leaves a record with no chat; the waker's clock starts when `github session send` ended well; a failed write leaves no part, and a part of a writer that is gone is removed at the next start, one of a running writer is left
- [x] 3b.2 Fix the code; update `PRIVACY.md`, `docs/design.md` and the README's limits
- [x] 3b.3 Run `npm test`, `npm run spec:validate` and deliberate breaks of the three fixes

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Archive this change as the last commit
