## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the issue, this change and the public interface: the start record and its cleanup; the line in a resumed chat with no record; no line with a live record of this chat, with only another chat's record or a dead process, for source `new` or `startup`, in a chat with no name, or on an error in the check; the second look after about 1.5 s; the waker's log line and none after a healthy wake
- [ ] 1.2 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 `core/copilot-starts.js`: write, clean up and read the start records; `npm run build`
- [ ] 2.2 The tool server writes its record at start; the session-start hook adds the line; the waker checks after a wake and logs
- [ ] 2.3 Update `docs/design.md` and `plugins/copilot/README.md`

## 3. Checks

- [ ] 3.1 Run `npm test` and `npm run spec:validate`
- [ ] 3.2 Run at least four deliberate breaks in a scratch copy and confirm each is caught by a test

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Archive this change as the last commit
