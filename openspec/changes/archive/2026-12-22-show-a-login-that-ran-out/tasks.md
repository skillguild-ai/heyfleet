## 1. Spec

- [x] 1.1 Create this change folder and check that `statusBar.update` needs no new capability in Orca

## 2. Independent tests (red first)

- [x] 2.1 A separate test author writes offline tests in `test/**/*issue173*.test.js` from the spec and the interface
- [x] 2.2 Run them and read the red failures before writing production code

## 3. Implementation, build and checks

- [x] 3.1 `core/login.js`, `core/mailroom.js`, `core/tools.js` and the callers' logs
- [x] 3.2 The status bar item in the Orca plugin
- [x] 3.3 `docs/design.md`, `README.md` and `plugins/orca/README.md`
- [x] 3.4 `npm run build`, `npm test`, `npm run spec:validate`
- [x] 3.5 At least four deliberate breaks in a scratch copy, each caught by a test

## 4. Review and archive

- [x] 4.1 Answer the review round
- [x] 4.2 Archive this change as the last commit
