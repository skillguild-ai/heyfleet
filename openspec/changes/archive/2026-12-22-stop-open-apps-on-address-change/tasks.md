## 1. Spec and design

- [x] 1.1 Create `openspec/changes/stop-open-apps-on-address-change/` with `proposal.md`, `tasks.md`, and `specs/identity-and-friends/spec.md`
- [x] 1.2 Update `docs/design.md` sentences on config re-reads, open apps after an address move, and setup's restart note

## 2. Independent tests (red first)

- [x] 2.1 Write public interface (`interface.md`) and have a separate test author write offline tests covering mailroom card refresh after a `person`/`machine` change, `whoami` and `send` refusal across harnesses (including Orca and Antigravity), setup restart note, and non-breaking cases (case/whitespace, repeat setup with same names)
- [x] 2.2 Run the new tests and confirm clean red failures before writing production code

## 3. Implementation and build

- [x] 3.1 Extend `topicsReader` in `core/pubsub.js` to detect normalized `person` and `machine` changes alongside `project`, `account` and `robot` with a plain-words error telling the user to quit the app and open it again
- [x] 3.2 Check config currency in `whoami` and `send` (`core/tools.js`), log `AGENT_MSG_CONFIG_CHANGED` once per change to stderr in `core/tool-server.js`, and wire it in `core/tool-server.js`, `plugins/antigravity/scripts/server.js`, `plugins/antigravity/sidecars/mailroom/main.js`, and `plugins/orca/bin/server.js`
- [x] 3.3 Emit the one-line note in `core/setup.js` only when this run actually replaced `config.json` with another `person` or `machine` on an already-set-up identity
- [x] 3.4 Run `npm run build` and verify affected unit tests and `npm run spec:validate` pass

## 4. Review fixes, mutation check, and archive

- [x] 4.1 Run hand mutation checks in a scratch copy (at least four meaningful breaks) and verify each is caught by tests
- [x] 4.2 Address PR 151 review findings (drop older missing-field rule, log `AGENT_MSG_CONFIG_CHANGED` once per change to stderr in `core/tool-server.js`, unify "quit <App> and open it again" advice, guard concurrent setup note, and test a real due card refresh red-before-fix)
- [x] 4.3 Archive `openspec/changes/stop-open-apps-on-address-change/` as the last commit after review
