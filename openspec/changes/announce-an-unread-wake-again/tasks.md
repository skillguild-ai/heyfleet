## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the report, this change and the public interface (`wakeDue`, `startWaker`, `promptSeen`, `inboxRead`, the tool server's `inbox`), with an injected clock and no real waits: the second wake after 5 minutes with no read, in Copilot and in Codex (start seen, and no start seen); a notice that came in those 5 minutes is counted in it; never a third wake for a notice; a read in time stops the second; an uncertain first wake gets none; an old hold with no stage repeats nothing; the second wake asks `ready` and the lease again
- [ ] 1.2 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 `core/copilot-waker.js` and `plugins/codex/scripts/waker.js`: the hold's stage and the second wake; `npm run build`
- [ ] 2.2 Update `docs/design.md` and the plugin READMEs

## 3. Checks

- [ ] 3.1 Run `npm test` and `npm run spec:validate`
- [ ] 3.2 Run deliberate breaks of the new code in a scratch copy and confirm each is caught by a test

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Archive this change as the last commit
