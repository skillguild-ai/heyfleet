## 1. Independent tests (red first)

- [x] 1.1 A separate test author writes tests from the spec and public interface covering computer-use launch variables and non-launch `ORCA_` variables (including unknown and empty ones) for all four desktop plugins
- [x] 1.2 Run the updated tests before changing the implementation and read the expected failures

## 2. Implementation

- [ ] 2.1 Implement the `ORCA_` exclusion rule (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) in `core/orca-env.js` and run `npm run build`
- [ ] 2.2 Mirror the rule in `plugins/antigravity/sidecars/mailroom/start.sh` and wire all four desktop plugin gates
- [ ] 2.3 Update `docs/design.md` (including the Copilot table row and the Orca-shell launch note) and the four plugin READMEs

## 3. Checks

- [ ] 3.1 Run the new tests, the touched existing plugin test files and `npm run spec:validate`
- [ ] 3.2 Run at least four deliberate breaks in a scratch copy (including dropping `ORCA_COMPUTER_`, ignoring an unknown name, and an empty unknown name in `start.sh`) and confirm each is caught by a test

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Archive this change as the last commit
