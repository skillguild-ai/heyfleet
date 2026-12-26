## 1. Independent tests (red first)

- [x] 1.1 A separate test author writes tests from the spec and public interface covering computer-use environment variables and Orca chat environment variables for all four desktop plugins
- [x] 1.2 Run the new tests before the implementation and read the expected failures

## 2. Implementation

- [ ] 2.1 Add shared Orca chat/terminal marker check in `core/orca-env.js` and run `npm run build`
- [ ] 2.2 Update the off-switch in Claude Code, Codex, Antigravity (gate and sidecar `start.sh`) and Copilot
- [ ] 2.3 Update `docs/design.md` and the four plugin READMEs

## 3. Checks

- [ ] 3.1 Run the new tests, the touched existing plugin test files and `npm run spec:validate`
- [ ] 3.2 Run at least four deliberate breaks in a scratch copy and confirm each is caught by a test

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Archive this change as the last commit
