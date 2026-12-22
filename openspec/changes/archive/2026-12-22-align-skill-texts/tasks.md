## 1. Specs and design

- [x] 1.1 Update `harness-plugins` delta spec ("A skill that teaches the habit") with the six shared skill rules
- [x] 1.2 Update `message-delivery` delta spec ("The sender learns what happened") with the Copilot wake-on `send` result scenario
- [x] 1.3 Update `docs/design.md` (Copilot `send` result table, Codex `~/.agent-msg` skill note, Copilot skill/friends summary)

## 2. Tests (separate test author, red before code)

- [x] 2.1 Write the shared skill rules, Copilot waker log, plugin manifest, and README tests
- [x] 2.2 Update `test/core/copilot-core.test.js` (Copilot wake-on `send` text) and `test/plugins/antigravity/layout.test.js` (remove spike 21/30 cleanup expectation)
- [x] 2.3 Run the new and updated tests against the unmodified code and verify expected red failures

## 3. Code, skills, manifests and READMEs

- [x] 3.1 Align the five `plugins/*/skills/agent-msg/SKILL.md` files on the shared rules while keeping harness-specific differences intact
- [x] 3.2 Update Copilot's wake-on answer in `core/tools.js` and failure log line in `plugins/copilot/scripts/waker.js`, and run `npm run build`
- [x] 3.3 Name GitHub Copilot in the four plugin descriptions (`claude-code`, `codex`, `orca`, `antigravity`)
- [x] 3.4 Update the root and plugin READMEs (live-folder installs, `agent-msg connect`, Antigravity spike cleanup and `friends` setup wording)

## 4. Verification and archive

- [x] 4.1 Run affected unit tests and `npm run spec:validate`
- [x] 4.2 Run hand mutation checks in a scratch copy
- [x] 4.3 Archive `openspec/changes/align-skill-texts/` as the last commit after review
