## 1. Delta specs

- [x] 1.1 Update `secure-messages` delta spec (temporary failure when Google's public keys cannot be read)
- [x] 1.2 Update `message-delivery` delta spec (remove `"idle"` report, MCP non-integer `lifetime` refusal, retry after unknown outcome stays unknown, mailroom stop on unreadable or changed `config.json`)
- [x] 1.3 Update `identity-and-friends` delta spec (case-insensitive `goog` topic rule, own friend code refused, waiting hello/accept before card arrives, `friends add` 10 s `"queued"`, second `friends remove` answers `"removed"`, pending-key notice refused after confirm, redelivered `rotate` duplicate after confirm, interrupted `rotate` recovery)
- [x] 1.4 Update `harness-plugins` delta spec (Codex `PreToolUse` three-tool allow, tool server started before setup, conflicting fallback options, `node-path`/`gcloud-dir` for Antigravity/Orca/Copilot, 60 s wait for running mailroom in `setup`/`rotate`)

## 2. Design document and plugin READMEs

- [x] 2.1 Update `docs/design.md` (remove `"idle"` report, arrival check order before signatures, certs temporary failure, MCP non-integer `lifetime`, retry unknown-outcome rule, conflicting fallback options, 60 s wait, rotation refusal/duplicate details, repeat remove, 7-day cap on waiting hellos/accepts)
- [x] 2.2 Update `plugins/codex/README.md` and `plugins/copilot/README.md` with all unknown wake outcomes (verify `plugins/antigravity/README.md` already reflects single-row drain)

## 3. Remove unused `onIdle`, proof tests, and verification

- [x] 3.1 Remove unused `onIdle` from `core/receive.js` and its test in `test/core/receive.test.js`, then run `npm run build`
- [x] 3.2 Add proof tests by a separate test author for scenarios not already held by existing tests, verify green on current code and red on one deliberate break each in a scratch copy
- [x] 3.3 Run `npm run spec:validate`, verify zero lost scenarios via scratch archive diff, and run affected unit tests
- [x] 3.4 Archive `openspec/changes/specs-say-what-the-code-does/` as the last commit after review
